"use strict";

const { compareSemver } = require("./coreUpgradePolicy");

const SUPPORTED_PLATFORMS = Object.freeze({
  WIN32: "win32",
  DARWIN_ARM64: "darwin-arm64",
  DARWIN_X64: "darwin-x64",
});

const INITIAL_RETRY_BACKOFF_MS = 30 * 1000;
const MAX_RETRY_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Parse an official desktop release version (`x.y.z`, no leading zeroes on numeric
 * segments, matching FlopsServer & `electron-updater`'s SemVer 2.0.0 parser).
 * Prerelease / build-metadata / leading-v / leading-zero / malformed strings are
 * rejected fail-closed so non-official builds never trigger automatic downloads.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeOfficialVersion(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const match = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(text);
  return match ? match[1] : null;
}

/**
 * Compare two official release versions via the shared strict semver comparator
 * in `main/coreUpgradePolicy.js`. Returns `-1 | 0 | 1`, or `null` if either
 * input is not a valid official `x.y.z` version.
 */
function compareOfficialVersions(a, b) {
  const na = normalizeOfficialVersion(a);
  const nb = normalizeOfficialVersion(b);
  if (!na || !nb) return null;
  return compareSemver(na, nb);
}

/**
 * Resolve the canonical Flops desktop release platform key matching
 * `main.js` (`_desktopUpdateFeedBase`), `ipcHandlers.js` (`app:getVersionHistory`),
 * and server `releasing_system/desktop.py`.
 *
 * Returns `null` on unsupported platforms (e.g. Linux) so realtime pushes
 * fail closed instead of invoking broken downloads.
 */
function resolveDesktopReleasePlatform(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    // Current Windows release builds target NSIS x64; expose canonical `win32` key.
    return arch === "arm64" || arch === "x64" || arch === "ia32"
      ? SUPPORTED_PLATFORMS.WIN32
      : null;
  }
  if (platform === "darwin") {
    return arch === "arm64"
      ? SUPPORTED_PLATFORMS.DARWIN_ARM64
      : SUPPORTED_PLATFORMS.DARWIN_X64;
  }
  return null;
}

function normalizePlatformKey(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (
    text === SUPPORTED_PLATFORMS.WIN32 ||
    text === SUPPORTED_PLATFORMS.DARWIN_ARM64 ||
    text === SUPPORTED_PLATFORMS.DARWIN_X64
  ) {
    return text;
  }
  return null;
}

const VALID_RELEASE_REASONS = new Set(["connect_snapshot", "release_published"]);

function clampPercent(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, num));
}

function sanitizeProgress(progress) {
  if (!progress || typeof progress !== "object") {
    return { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 };
  }
  const bytesPerSecond = Number(progress.bytesPerSecond);
  const transferred = Number(progress.transferred);
  const total = Number(progress.total);
  return {
    percent: clampPercent(progress.percent),
    bytesPerSecond: Number.isFinite(bytesPerSecond) && bytesPerSecond >= 0 ? bytesPerSecond : 0,
    transferred: Number.isFinite(transferred) && transferred >= 0 ? transferred : 0,
    total: Number.isFinite(total) && total >= 0 ? total : 0,
  };
}

function formatUpdaterError(err) {
  if (!err) return "检查更新失败";
  if (typeof err === "string") return err.trim() || "检查更新失败";
  const msg = String(err.message || err).trim();
  return msg || "检查更新失败";
}

function defaultGetWindows(getMainWindow) {
  const list = [];
  const main = typeof getMainWindow === "function" ? getMainWindow() : null;
  if (main && !main.isDestroyed()) list.push(main);
  return list;
}

/**
 * Authoritative main-process desktop updater controller.
 *
 * Responsibilities:
 * - Single source of truth for update state across renderer reloads and window
 *   destroy/recreate cycles (`getState()` + `app:update-state` broadcasts).
 * - Processes server realtime release hints (`handleServerRelease`), validating
 *   platform and strict official semver before triggering the trusted
 *   `electron-updater` feed check (never trusts download URLs from push events).
 * - Deduplicates concurrent checks/downloads; queues a newer release if one
 *   arrives mid-download rather than spawning parallel downloads.
 * - Handles download failure + exponential backoff on automatic reconnect retries
 *   while allowing immediate manual retry.
 * - Enforces single-flight user-initiated `quitAndInstall()` and disables silent
 *   install-on-quit (`autoInstallOnAppQuit = false`) when `configureAutoUpdater`
 *   is enabled.
 */
function createDesktopUpdaterController(options = {}) {
  const {
    app,
    autoUpdater,
    getMainWindow,
    getBroadcastWindows,
    runQuitAndInstallUpdate,
    businessNetwork,
    platform = process.platform,
    arch = process.arch,
    now = () => Date.now(),
    emitLegacyEvents = false,
    configureAutoUpdater = false,
  } = options;

  const platformKey = resolveDesktopReleasePlatform(platform, arch);
  const readCurrentVersion = () => {
    try {
      return normalizeOfficialVersion(app?.getVersion?.()) || "";
    } catch (_err) {
      return "";
    }
  };

  let state = {
    status: "idle", // idle | checking | available | downloading | downloaded | up-to-date | error
    currentVersion: readCurrentVersion(),
    platform: platformKey,
    arch: String(arch || ""),
    availableVersion: "",
    downloadedVersion: "",
    targetVersion: "",
    progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
    error: "",
    source: "idle", // idle | manual | realtime | menu | startup
    installing: false,
    canRetry: false,
    updatedAt: now(),
  };

  let attached = false;
  let checkInFlight = false;
  let downloadInFlight = false;
  let installInFlightPromise = null;
  let queuedServerSignal = null;
  let failureCount = 0;
  let lastFailedVersion = "";
  let nextAutoRetryAfter = 0;
  let listeners = [];

  function getSnapshot() {
    return {
      ...state,
      currentVersion: state.currentVersion || readCurrentVersion(),
      progress: { ...state.progress },
    };
  }

  function sendToWindows(channel, payload) {
    const windows =
      typeof getBroadcastWindows === "function"
        ? getBroadcastWindows()
        : defaultGetWindows(getMainWindow);
    if (!Array.isArray(windows)) return;
    for (const win of windows) {
      if (!win || typeof win.isDestroyed !== "function" || win.isDestroyed()) continue;
      const wc = win.webContents;
      if (!wc || (typeof wc.isDestroyed === "function" && wc.isDestroyed())) continue;
      try {
        if (payload === undefined) wc.send(channel);
        else wc.send(channel, payload);
      } catch (_err) {
        // Window may be tearing down concurrently.
      }
    }
  }

  function broadcastState() {
    sendToWindows("app:update-state", getSnapshot());
  }

  function setState(patch, legacyEvent) {
    state = {
      ...state,
      currentVersion: readCurrentVersion() || state.currentVersion,
      ...patch,
      updatedAt: now(),
    };
    broadcastState();
    if (emitLegacyEvents && legacyEvent) {
      sendToWindows(legacyEvent.channel, legacyEvent.payload);
    }
  }

  function isSameOrNewerThan(candidate, baseline) {
    const cmp = compareOfficialVersions(candidate, baseline);
    return cmp !== null && cmp >= 0;
  }

  function isStrictlyNewer(candidate, baseline) {
    const cmp = compareOfficialVersions(candidate, baseline);
    return cmp !== null && cmp > 0;
  }

  function resetBackoff() {
    failureCount = 0;
    lastFailedVersion = "";
    nextAutoRetryAfter = 0;
  }

  function recordFailureBackoff(versionHint) {
    const normalized = normalizeOfficialVersion(versionHint) || state.targetVersion || state.availableVersion || "";
    if (normalized && normalized === lastFailedVersion) {
      failureCount += 1;
    } else {
      lastFailedVersion = normalized;
      failureCount = 1;
    }
    const backoff = Math.min(
      MAX_RETRY_BACKOFF_MS,
      INITIAL_RETRY_BACKOFF_MS * Math.pow(2, Math.max(0, failureCount - 1)),
    );
    nextAutoRetryAfter = now() + backoff;
  }

  function maybeDrainQueuedServerSignal() {
    if (!queuedServerSignal || checkInFlight || downloadInFlight || state.installing) return;
    const pending = queuedServerSignal;
    queuedServerSignal = null;
    void handleServerRelease(pending);
  }

  function onCheckingForUpdate() {
    checkInFlight = true;
    if (state.status !== "checking" && !downloadInFlight) {
      setState({
        status: "checking",
        error: "",
        canRetry: false,
      });
    }
  }

  function onUpdateAvailable(info) {
    checkInFlight = false;
    const version = normalizeOfficialVersion(info?.version) || String(info?.version || "").trim();
    const autoDownloadEnabled = autoUpdater ? autoUpdater.autoDownload !== false : true;
    downloadInFlight = autoDownloadEnabled;
    const nextTarget = version || state.targetVersion;
    setState(
      {
        status: "available",
        availableVersion: version,
        targetVersion: nextTarget,
        downloadedVersion:
          state.downloadedVersion && version && isStrictlyNewer(version, state.downloadedVersion)
            ? ""
            : state.downloadedVersion,
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        error: "",
        canRetry: false,
      },
      { channel: "app:update-available", payload: { version } },
    );
  }

  function onUpdateNotAvailable() {
    checkInFlight = false;
    downloadInFlight = false;
    resetBackoff();
    if (state.status === "downloaded" && state.downloadedVersion) {
      // Preserve already-downloaded state if a redundant check returned not-available.
      broadcastState();
      return;
    }
    setState(
      {
        status: "up-to-date",
        availableVersion: "",
        targetVersion: "",
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        error: "",
        canRetry: false,
      },
      { channel: "app:update-not-available" },
    );
    maybeDrainQueuedServerSignal();
  }

  function onDownloadProgress(rawProgress) {
    checkInFlight = false;
    downloadInFlight = true;
    const progress = sanitizeProgress(rawProgress);
    setState(
      {
        status: "downloading",
        progress,
        error: "",
        canRetry: false,
      },
      { channel: "app:update-download-progress", payload: progress },
    );
  }

  function onUpdateDownloaded(event) {
    checkInFlight = false;
    downloadInFlight = false;
    resetBackoff();
    const version =
      normalizeOfficialVersion(event?.version) ||
      state.availableVersion ||
      state.targetVersion ||
      "";
    setState(
      {
        status: "downloaded",
        availableVersion: version || state.availableVersion,
        downloadedVersion: version,
        targetVersion: version || state.targetVersion,
        progress: { ...state.progress, percent: 100 },
        error: "",
        canRetry: false,
      },
      { channel: "app:update-downloaded", payload: version ? { version } : undefined },
    );
    maybeDrainQueuedServerSignal();
  }

  function onUpdateCancelled() {
    checkInFlight = false;
    downloadInFlight = false;
    if (state.status === "downloaded") return;
    setState({
      status: "idle",
      progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
      error: "",
      canRetry: Boolean(state.targetVersion || state.availableVersion),
    });
    maybeDrainQueuedServerSignal();
  }

  function onUpdateError(err) {
    const wasDownloading = downloadInFlight;
    checkInFlight = false;
    downloadInFlight = false;
    const message = formatUpdaterError(err);
    const knownVersion = state.availableVersion || state.targetVersion || "";
    recordFailureBackoff(knownVersion);
    if (!wasDownloading && state.downloadedVersion) {
      // Metadata check failed before executeDownload touched pending cache;
      // preserve the already-downloaded update so the user can still install it.
      setState(
        {
          status: "downloaded",
          error: message,
          canRetry: false,
        },
        { channel: "app:update-error", payload: { message } },
      );
      return;
    }
    setState(
      {
        status: "error",
        // If a newer download failed, electron-updater's executeDownload clears pending cache;
        // do not keep stale downloadedVersion claimed as installable.
        downloadedVersion: "",
        error: message,
        canRetry: true,
      },
      { channel: "app:update-error", payload: { message } },
    );
  }

  function attach() {
    if (attached || !autoUpdater) return;
    attached = true;

    if (configureAutoUpdater) {
      // Download automatically once checkForUpdates finds a newer version,
      // but NEVER silently install on app quit or auto-restart without user click.
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = false;
    }

    const bindings = [
      ["checking-for-update", onCheckingForUpdate],
      ["update-available", onUpdateAvailable],
      ["update-not-available", onUpdateNotAvailable],
      ["download-progress", onDownloadProgress],
      ["update-downloaded", onUpdateDownloaded],
      ["update-cancelled", onUpdateCancelled],
      ["error", onUpdateError],
    ];

    if (typeof autoUpdater.on === "function") {
      for (const [eventName, handler] of bindings) {
        autoUpdater.on(eventName, handler);
        listeners.push([eventName, handler]);
      }
    }
  }

  function detach() {
    if (!attached || !autoUpdater) return;
    if (typeof autoUpdater.removeListener === "function") {
      for (const [eventName, handler] of listeners) {
        autoUpdater.removeListener(eventName, handler);
      }
    }
    listeners = [];
    attached = false;
  }

  function checkForUpdates({ source = "manual", targetVersion = "", force = false } = {}) {
    if (!autoUpdater || typeof autoUpdater.checkForUpdates !== "function") {
      return Promise.resolve({ ok: false, reason: "updater_unavailable", state: getSnapshot() });
    }
    if (!platformKey) {
      return Promise.resolve({ ok: false, reason: "unsupported_platform", state: getSnapshot() });
    }
    if (state.installing) {
      return Promise.resolve({ ok: true, skipped: true, reason: "installing", state: getSnapshot() });
    }
    if (checkInFlight || downloadInFlight) {
      return Promise.resolve({ ok: true, skipped: true, reason: "in_flight", state: getSnapshot() });
    }

    const normalizedTarget = normalizeOfficialVersion(targetVersion) || "";
    if (
      !force &&
      state.status === "downloaded" &&
      state.downloadedVersion &&
      (!normalizedTarget || isSameOrNewerThan(state.downloadedVersion, normalizedTarget))
    ) {
      broadcastState();
      return Promise.resolve({ ok: true, skipped: true, reason: "already_downloaded", state: getSnapshot() });
    }

    if (businessNetwork && typeof businessNetwork.requireReady === "function") {
      try {
        businessNetwork.requireReady();
      } catch (err) {
        const message = formatUpdaterError(err);
        if (source === "manual") {
          setState(
            {
              status: "error",
              source,
              error: message,
              canRetry: true,
            },
            { channel: "app:update-error", payload: { message } },
          );
        }
        return Promise.resolve({ ok: false, reason: "network_not_ready", error: message, state: getSnapshot() });
      }
    }

    if (source === "manual" || source === "menu") {
      resetBackoff();
    }

    checkInFlight = true;
    setState({
      status: "checking",
      source,
      targetVersion: normalizedTarget || state.targetVersion,
      error: "",
      canRetry: false,
    });

    let checkPromise;
    try {
      checkPromise = Promise.resolve(autoUpdater.checkForUpdates());
    } catch (err) {
      onUpdateError(err);
      return Promise.resolve({ ok: false, reason: "check_threw", error: formatUpdaterError(err), state: getSnapshot() });
    }

    return checkPromise
      .then((result) => {
        if (result == null) {
          // electron-updater returns null without emitting events when !isUpdaterActive().
          checkInFlight = false;
          downloadInFlight = false;
          setState({
            status: source === "manual" ? "up-to-date" : "idle",
            error: "",
            canRetry: false,
          });
          return { ok: true, skipped: true, reason: "updater_inactive", state: getSnapshot() };
        }
        // Attach a rejection handler to downloadPromise so a mid-download error
        // never triggers an unhandledPromiseRejection.
        if (result.downloadPromise && typeof result.downloadPromise.catch === "function") {
          result.downloadPromise.catch((err) => {
            // If electron-updater already emitted 'error', state is already 'error'.
            if (downloadInFlight || checkInFlight) {
              onUpdateError(err);
            }
          });
        }
        if (result.isUpdateAvailable === false && checkInFlight) {
          onUpdateNotAvailable();
        }
        return { ok: true, started: true, state: getSnapshot() };
      })
      .catch((err) => {
        if (checkInFlight || downloadInFlight || state.status !== "error") {
          onUpdateError(err);
        }
        return { ok: false, reason: "check_failed", error: formatUpdaterError(err), state: getSnapshot() };
      });
  }

  /**
   * Handle a normalized realtime `desktop_release_latest` notification from the server.
   *
   * Security boundary: strictly requires `channel === "stable"`, exact matching
   * `platform` (`win32` | `darwin-arm64` | `darwin-x64`), official semver `version`,
   * and valid `reason` (`connect_snapshot` | `release_published`).
   * No download URL or binary metadata from the event is ever used; downloads
   * always proceed exclusively through `electron-updater`'s trusted feed.
   */
  function handleServerRelease(signal) {
    if (!signal || typeof signal !== "object") {
      return Promise.resolve({ ok: false, accepted: false, reason: "invalid_signal", state: getSnapshot() });
    }
    if (!platformKey) {
      return Promise.resolve({ ok: true, accepted: false, reason: "unsupported_platform", state: getSnapshot() });
    }
    if (signal.type !== undefined && signal.type !== "desktop_release_latest") {
      return Promise.resolve({ ok: true, accepted: false, reason: "invalid_event_type", state: getSnapshot() });
    }
    if (signal.channel !== "stable") {
      return Promise.resolve({ ok: true, accepted: false, reason: "unsupported_channel", state: getSnapshot() });
    }
    const signalReason = typeof signal.reason === "string" ? signal.reason.trim() : "";
    if (!VALID_RELEASE_REASONS.has(signalReason)) {
      return Promise.resolve({ ok: true, accepted: false, reason: "invalid_reason", state: getSnapshot() });
    }
    const signalPlatform = normalizePlatformKey(signal.platform);
    if (!signalPlatform || signalPlatform !== platformKey) {
      return Promise.resolve({ ok: true, accepted: false, reason: "platform_mismatch", state: getSnapshot() });
    }
    const latestVersion = normalizeOfficialVersion(signal.version);
    if (!latestVersion) {
      return Promise.resolve({ ok: true, accepted: false, reason: "invalid_version", state: getSnapshot() });
    }
    const currentVersion = readCurrentVersion();
    if (!currentVersion) {
      return Promise.resolve({ ok: true, accepted: false, reason: "current_version_unknown", state: getSnapshot() });
    }
    if (!isStrictlyNewer(latestVersion, currentVersion)) {
      return Promise.resolve({
        ok: true,
        accepted: false,
        reason: "not_newer",
        currentVersion,
        latestVersion,
        state: getSnapshot(),
      });
    }

    if (state.installing) {
      return Promise.resolve({ ok: true, accepted: false, reason: "installing", state: getSnapshot() });
    }

    if (state.status === "downloaded" && state.downloadedVersion && isSameOrNewerThan(state.downloadedVersion, latestVersion)) {
      return Promise.resolve({
        ok: true,
        accepted: false,
        reason: "already_downloaded",
        downloadedVersion: state.downloadedVersion,
        state: getSnapshot(),
      });
    }

    if (checkInFlight || downloadInFlight) {
      const inFlightVersion = state.availableVersion || state.targetVersion;
      if (inFlightVersion && isStrictlyNewer(latestVersion, inFlightVersion)) {
        // Queue newer version until current check/download finishes; never run parallel downloads.
        queuedServerSignal = {
          type: "desktop_release_latest",
          channel: "stable",
          reason: signalReason,
          platform: signalPlatform,
          version: latestVersion,
        };
        return Promise.resolve({
          ok: true,
          accepted: true,
          queued: true,
          reason: "queued_newer_release",
          state: getSnapshot(),
        });
      }
      return Promise.resolve({
        ok: true,
        accepted: false,
        reason: "already_in_flight",
        state: getSnapshot(),
      });
    }

    const isSameFailedVersion = Boolean(lastFailedVersion && latestVersion === lastFailedVersion);
    if (isSameFailedVersion && now() < nextAutoRetryAfter) {
      // Avoid tight retry loops on flapping reconnects or repeated pushes for the
      // same failed version; a strictly newer release or explicit manual retry
      // bypasses this backoff.
      return Promise.resolve({
        ok: true,
        accepted: false,
        reason: "retry_backoff",
        retryAfterMs: Math.max(0, nextAutoRetryAfter - now()),
        state: getSnapshot(),
      });
    }

    return checkForUpdates({
      source: "realtime",
      targetVersion: latestVersion,
      force: Boolean(state.downloadedVersion && isStrictlyNewer(latestVersion, state.downloadedVersion)),
    }).then((res) => ({
      ...res,
      accepted: Boolean(res.ok && res.started),
    }));
  }

  /**
   * User-initiated restart & install. Guarded so repeated clicks or concurrent
   * calls from top capsule + Settings invoke `runQuitAndInstallUpdate()` at most ONCE.
   */
  function quitAndInstall() {
    if (installInFlightPromise) {
      return installInFlightPromise;
    }
    if (state.status !== "downloaded") {
      return Promise.resolve({
        ok: false,
        reason: "not_downloaded",
        state: getSnapshot(),
      });
    }
    if (!autoUpdater || typeof runQuitAndInstallUpdate !== "function") {
      return Promise.resolve({
        ok: false,
        reason: "install_unavailable",
        state: getSnapshot(),
      });
    }

    setState({ installing: true, error: "" });

    let rawResult;
    try {
      rawResult = runQuitAndInstallUpdate();
    } catch (err) {
      const message = formatUpdaterError(err);
      setState(
        {
          installing: false,
          error: message,
          canRetry: true,
        },
        { channel: "app:update-error", payload: { message } },
      );
      return Promise.resolve({ ok: false, triggered: false, error: message, state: getSnapshot() });
    }

    installInFlightPromise = Promise.resolve(rawResult)
      .then(() => ({ ok: true, triggered: true, state: getSnapshot() }))
      .catch((err) => {
        installInFlightPromise = null;
        const message = formatUpdaterError(err);
        setState(
          {
            installing: false,
            error: message,
            canRetry: true,
          },
          { channel: "app:update-error", payload: { message } },
        );
        return { ok: false, triggered: false, error: message, state: getSnapshot() };
      });

    return installInFlightPromise;
  }

  return {
    attach,
    detach,
    getState: getSnapshot,
    checkForUpdates,
    handleServerRelease,
    quitAndInstall,
  };
}

module.exports = {
  SUPPORTED_PLATFORMS,
  INITIAL_RETRY_BACKOFF_MS,
  MAX_RETRY_BACKOFF_MS,
  normalizeOfficialVersion,
  compareOfficialVersions,
  resolveDesktopReleasePlatform,
  normalizePlatformKey,
  createDesktopUpdaterController,
};

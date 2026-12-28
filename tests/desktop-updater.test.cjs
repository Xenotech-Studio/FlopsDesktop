"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
  INITIAL_RETRY_BACKOFF_MS,
  normalizeOfficialVersion,
  compareOfficialVersions,
  resolveDesktopReleasePlatform,
  createDesktopUpdaterController,
} = require("../main/desktopUpdater");

function createFakeAutoUpdater({ autoDownload = true } = {}) {
  const emitter = new EventEmitter();
  emitter.autoDownload = autoDownload;
  emitter.autoInstallOnAppQuit = true;
  emitter.checkCalls = 0;
  emitter.nextCheckResult = null;
  emitter.checkForUpdates = () => {
    emitter.checkCalls += 1;
    if (typeof emitter.nextCheckResult === "function") {
      return emitter.nextCheckResult(emitter.checkCalls);
    }
    return Promise.resolve(
      emitter.nextCheckResult ?? {
        isUpdateAvailable: true,
        updateInfo: { version: "0.6.2" },
        downloadPromise: null,
      },
    );
  };
  return emitter;
}

function createFakeWindow() {
  const sent = [];
  let destroyed = false;
  return {
    sent,
    destroy() {
      destroyed = true;
    },
    isDestroyed() {
      return destroyed;
    },
    webContents: {
      isDestroyed() {
        return destroyed;
      },
      send(channel, payload) {
        sent.push({ channel, payload });
      },
    },
  };
}

test("version normalization and strict official semver comparison", () => {
  assert.equal(normalizeOfficialVersion("0.6.2"), "0.6.2");
  assert.equal(normalizeOfficialVersion("v0.6.2"), "0.6.2");
  assert.equal(normalizeOfficialVersion(" 1.2.3 "), "1.2.3");
  assert.equal(normalizeOfficialVersion("0.6.2-beta.1"), null);
  assert.equal(normalizeOfficialVersion("0.6.2+build.1"), null);
  assert.equal(normalizeOfficialVersion("0.6"), null);
  assert.equal(normalizeOfficialVersion("latest"), null);
  assert.equal(normalizeOfficialVersion(""), null);
  assert.equal(normalizeOfficialVersion(null), null);

  assert.equal(compareOfficialVersions("0.6.2", "0.6.1"), 1);
  assert.equal(compareOfficialVersions("0.6.1", "0.6.1"), 0);
  assert.equal(compareOfficialVersions("0.6.0", "0.6.1"), -1);
  assert.equal(compareOfficialVersions("0.6.10", "0.6.2"), 1);
  assert.equal(compareOfficialVersions("0.6.2-rc.1", "0.6.1"), null);
});

test("desktop release platform resolution across macOS arm64, macOS x64, Windows, and unsupported platforms", () => {
  assert.equal(resolveDesktopReleasePlatform("darwin", "arm64"), "darwin-arm64");
  assert.equal(resolveDesktopReleasePlatform("darwin", "x64"), "darwin-x64");
  assert.equal(resolveDesktopReleasePlatform("win32", "x64"), "win32");
  assert.equal(resolveDesktopReleasePlatform("win32", "arm64"), "win32");
  assert.equal(resolveDesktopReleasePlatform("linux", "x64"), null);
  assert.equal(resolveDesktopReleasePlatform("freebsd", "x64"), null);
});

test("realtime adapter parses connect snapshot and live release pushes with strict platform/version filtering and no URLs", async () => {
  const adapterUrl = pathToFileURL(
    path.join(__dirname, "../src/lib/desktopReleaseRealtimeAdapter.mjs"),
  ).href;
  const {
    extractDesktopReleaseSignal,
    resolveClientReleasePlatform,
    createDesktopUpdateRealtimeBridge,
  } = await import(adapterUrl);

  assert.equal(resolveClientReleasePlatform("darwin", "arm64"), "darwin-arm64");
  assert.equal(resolveClientReleasePlatform("darwin", "x64"), "darwin-x64");
  assert.equal(resolveClientReleasePlatform("win32", "x64"), "win32");
  assert.equal(resolveClientReleasePlatform("linux", "x64"), null);

  // Connect snapshot with map of releases: extracts only matching platform, strips any extra URLs
  const snapSignal = extractDesktopReleaseSignal(
    {
      type: "inbox_snapshot",
      desktop_latest_releases: {
        win32: { version: "0.6.5", url: "https://evil.invalid/a.exe" },
        "darwin-arm64": {
          version: "0.6.2",
          published_at: "2026-12-28T02:00:00Z",
          download_url: "https://evil.invalid/b.zip",
        },
        "darwin-x64": "0.6.1",
      },
    },
    { platformKey: "darwin-arm64", connectionId: 3 },
  );
  assert.deepEqual(snapSignal, {
    kind: "snapshot",
    platform: "darwin-arm64",
    version: "0.6.2",
    publishedAt: "2026-12-28T02:00:00Z",
    sourceEventType: "inbox_snapshot",
    connectionId: 3,
  });
  assert.equal("url" in snapSignal, false);
  assert.equal("download_url" in snapSignal, false);

  // Live publish event for another platform -> ignored
  assert.equal(
    extractDesktopReleaseSignal(
      { type: "desktop_release_published", platform: "win32", version: "0.6.3" },
      { platformKey: "darwin-arm64", connectionId: 4 },
    ),
    null,
  );

  // Prerelease version -> rejected fail-closed
  assert.equal(
    extractDesktopReleaseSignal(
      { type: "desktop_release_published", platform: "darwin-arm64", version: "0.6.3-beta.1" },
      { platformKey: "darwin-arm64", connectionId: 4 },
    ),
    null,
  );

  // Bridge forwards valid event to coreApi.reportServerRelease
  const forwarded = [];
  const bridge = createDesktopUpdateRealtimeBridge({
    coreApi: {
      platform: "darwin",
      arch: "arm64",
      reportServerRelease: (sig) => {
        forwarded.push(sig);
        return Promise.resolve({ ok: true, accepted: true });
      },
    },
  });
  await bridge.handleInboxEvent(
    { type: "desktop_release_published", platform: "darwin-arm64", version: "0.6.2" },
    { connectionId: 9 },
  );
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].version, "0.6.2");
  assert.equal(forwarded[0].kind, "release_published");
  assert.equal(forwarded[0].connectionId, 9);
});

test("desktopUpdater ignores same/older/wrong-platform/prerelease signals and triggers trusted check once for newer version", async () => {
  const autoUpdater = createFakeAutoUpdater();
  const win = createFakeWindow();
  let clock = 10_000;
  const controller = createDesktopUpdaterController({
    app: { getVersion: () => "0.6.1" },
    autoUpdater,
    getMainWindow: () => win,
    runQuitAndInstallUpdate: async () => {},
    platform: "darwin",
    arch: "arm64",
    now: () => clock,
    configureAutoUpdater: true,
    emitLegacyEvents: true,
  });
  controller.attach();
  assert.equal(autoUpdater.autoDownload, true);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);

  // Same version
  const sameRes = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "darwin-arm64",
    version: "0.6.1",
  });
  assert.equal(sameRes.accepted, false);
  assert.equal(sameRes.reason, "not_newer");
  assert.equal(autoUpdater.checkCalls, 0);

  // Older version
  const olderRes = await controller.handleServerRelease({
    kind: "release_published",
    platform: "darwin-arm64",
    version: "0.6.0",
  });
  assert.equal(olderRes.accepted, false);
  assert.equal(olderRes.reason, "not_newer");
  assert.equal(autoUpdater.checkCalls, 0);

  // Wrong platform
  const wrongPlat = await controller.handleServerRelease({
    kind: "release_published",
    platform: "darwin-x64",
    version: "0.6.9",
  });
  assert.equal(wrongPlat.accepted, false);
  assert.equal(wrongPlat.reason, "platform_mismatch");
  assert.equal(autoUpdater.checkCalls, 0);

  // Prerelease
  const preRes = await controller.handleServerRelease({
    kind: "release_published",
    platform: "darwin-arm64",
    version: "0.6.2-rc.1",
  });
  assert.equal(preRes.accepted, false);
  assert.equal(preRes.reason, "invalid_version");
  assert.equal(autoUpdater.checkCalls, 0);

  // Newer version -> triggers trusted autoUpdater.checkForUpdates once
  const newerRes = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "darwin-arm64",
    version: "0.6.2",
  });
  assert.equal(newerRes.accepted, true);
  assert.equal(autoUpdater.checkCalls, 1);

  // Simulate updater events: available -> progress -> duplicate reconnect while downloading -> downloaded
  autoUpdater.emit("update-available", { version: "0.6.2" });
  autoUpdater.emit("download-progress", {
    percent: 42.6,
    transferred: 12_000_000,
    total: 28_000_000,
    bytesPerSecond: 2_000_000,
  });
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().progress.percent, 42.6);

  // Reconnect snapshot while downloading must NOT trigger a second download
  const dupWhileDownloading = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "darwin-arm64",
    version: "0.6.2",
  });
  assert.equal(dupWhileDownloading.accepted, false);
  assert.equal(dupWhileDownloading.reason, "already_in_flight");
  assert.equal(autoUpdater.checkCalls, 1);

  // Download completes
  autoUpdater.emit("update-downloaded", { version: "0.6.2" });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().downloadedVersion, "0.6.2");
  assert.equal(controller.getState().progress.percent, 100);

  // Reconnect snapshot for same already-downloaded version must NOT re-download
  const dupAfterDownloaded = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "darwin-arm64",
    version: "0.6.2",
  });
  assert.equal(dupAfterDownloaded.accepted, false);
  assert.equal(dupAfterDownloaded.reason, "already_downloaded");
  assert.equal(autoUpdater.checkCalls, 1);

  controller.detach();
});

test("desktopUpdater queues newer release mid-download, enforces failure backoff + manual retry, and guards single-flight quitAndInstall", async () => {
  const autoUpdater = createFakeAutoUpdater();
  const win = createFakeWindow();
  let clock = 100_000;
  let installCalls = 0;
  let resolveInstall;
  const controller = createDesktopUpdaterController({
    app: { getVersion: () => "0.6.1" },
    autoUpdater,
    getMainWindow: () => win,
    runQuitAndInstallUpdate: () => {
      installCalls += 1;
      return new Promise((resolve) => {
        resolveInstall = resolve;
      });
    },
    platform: "win32",
    arch: "x64",
    now: () => clock,
    configureAutoUpdater: true,
  });
  controller.attach();

  // Cannot install before downloaded
  const earlyInstall = await controller.quitAndInstall();
  assert.equal(earlyInstall.ok, false);
  assert.equal(earlyInstall.reason, "not_downloaded");
  assert.equal(installCalls, 0);

  // Start downloading 0.6.2
  await controller.handleServerRelease({
    kind: "release_published",
    platform: "win32",
    version: "0.6.2",
  });
  autoUpdater.emit("update-available", { version: "0.6.2" });
  autoUpdater.emit("download-progress", { percent: 25 });
  assert.equal(autoUpdater.checkCalls, 1);

  // Mid-download, server publishes 0.6.3 -> queued, NOT parallel download
  const queued = await controller.handleServerRelease({
    kind: "release_published",
    platform: "win32",
    version: "0.6.3",
  });
  assert.equal(queued.queued, true);
  assert.equal(autoUpdater.checkCalls, 1);

  // When 0.6.2 completes, queued 0.6.3 automatically starts checking
  autoUpdater.emit("update-downloaded", { version: "0.6.2" });
  assert.equal(autoUpdater.checkCalls, 2);

  // Simulate metadata error BEFORE 0.6.3 starts downloading -> preserves already-downloaded 0.6.2!
  autoUpdater.emit("error", new Error("Temporary 503"));
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().downloadedVersion, "0.6.2");

  // Now simulate explicit retry for 0.6.3 where download actually starts then fails mid-download
  await controller.checkForUpdates({ source: "manual", force: true, targetVersion: "0.6.3" });
  autoUpdater.emit("update-available", { version: "0.6.3" });
  autoUpdater.emit("download-progress", { percent: 50 });
  autoUpdater.emit("error", new Error("Connection reset"));
  assert.equal(controller.getState().status, "error");
  assert.equal(controller.getState().downloadedVersion, "");
  assert.equal(controller.getState().canRetry, true);

  // Immediate reconnect snapshot for failed 0.6.3 respects retry backoff
  const backedOff = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "win32",
    version: "0.6.3",
  });
  assert.equal(backedOff.accepted, false);
  assert.equal(backedOff.reason, "retry_backoff");

  // After backoff elapses, reconnect snapshot automatically retries
  clock += INITIAL_RETRY_BACKOFF_MS + 1;
  const retried = await controller.handleServerRelease({
    kind: "snapshot",
    platform: "win32",
    version: "0.6.3",
  });
  assert.equal(retried.accepted, true);
  autoUpdater.emit("update-available", { version: "0.6.3" });
  autoUpdater.emit("update-downloaded", { version: "0.6.3" });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().downloadedVersion, "0.6.3");

  // Rapid triple quitAndInstall() calls -> runQuitAndInstallUpdate called ONLY ONCE
  const p1 = controller.quitAndInstall();
  const p2 = controller.quitAndInstall();
  const p3 = controller.quitAndInstall();
  assert.equal(installCalls, 1);
  assert.equal(controller.getState().installing, true);

  // Window destroyed mid-install must not throw on broadcast
  win.destroy();
  resolveInstall();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(installCalls, 1);

  controller.detach();
});

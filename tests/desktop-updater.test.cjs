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
  emitter.setFeedUrlCalls = 0;
  emitter.setFeedURL = () => {
    emitter.setFeedUrlCalls += 1;
  };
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

function releaseEvent(patch = {}) {
  return {
    type: "desktop_release_latest",
    platform: "darwin-arm64",
    version: "0.6.2",
    channel: "stable",
    release_date: "2026-12-28T02:00:00Z",
    reason: "connect_snapshot",
    ...patch,
  };
}

test("version normalization matches electron-updater semver (strict 3-segment, no leading zeroes)", async () => {
  const semver = require("semver");
  const adapterUrl = pathToFileURL(
    path.join(__dirname, "../src/lib/desktopReleaseRealtimeAdapter.mjs"),
  ).href;
  const { normalizeOfficialReleaseVersion } = await import(adapterUrl);

  const validVersions = ["0.0.0", "0.6.2", "0.6.10", "1.2.3", "10.0.20"];
  for (const v of validVersions) {
    assert.equal(normalizeOfficialVersion(v), v);
    assert.equal(normalizeOfficialReleaseVersion(v), v);
    assert.equal(semver.parse(v)?.version, v);
  }
  assert.equal(normalizeOfficialVersion(" 1.2.3 "), "1.2.3");
  assert.equal(normalizeOfficialReleaseVersion(" 1.2.3 "), "1.2.3");

  // Leading zeroes, prereleases, build metadata, v-prefix, wrong segment counts all rejected fail-closed
  const invalidVersions = [
    "01.2.3",
    "0.06.2",
    "0.6.02",
    "00.0.1",
    "v0.6.2",
    "0.6.2-beta.1",
    "0.6.2-rc.1",
    "0.6.2+build.1",
    "0.6",
    "0.6.2.1",
    "latest",
    "",
    null,
  ];
  for (const bad of invalidVersions) {
    assert.equal(normalizeOfficialVersion(bad), null, `controller must reject ${String(bad)}`);
    assert.equal(normalizeOfficialReleaseVersion(bad), null, `adapter must reject ${String(bad)}`);
    if (typeof bad === "string" && /^\d+\.\d+\.\d+$/.test(bad)) {
      // Confirm electron-updater's semver.parse also rejects leading-zero numeric segments
      assert.equal(semver.parse(bad), null, `semver.parse must also reject leading-zero ${bad}`);
    }
  }

  assert.equal(compareOfficialVersions("0.6.2", "0.6.1"), 1);
  assert.equal(compareOfficialVersions("0.6.1", "0.6.1"), 0);
  assert.equal(compareOfficialVersions("0.6.0", "0.6.1"), -1);
  assert.equal(compareOfficialVersions("0.6.10", "0.6.2"), 1);
  assert.equal(compareOfficialVersions("0.06.2", "0.6.1"), null);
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

test("realtime adapter strictly enforces desktop_release_latest + stable channel + exact platform + valid semver and strips URLs", async () => {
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

  // Valid connect_snapshot event (even if attacker/proxy injects URL fields, they are stripped)
  const snapSignal = extractDesktopReleaseSignal(
    releaseEvent({
      reason: "connect_snapshot",
      url: "https://evil.invalid/a.zip",
      download_url: "https://evil.invalid/b.zip",
      feed_url: "https://evil.invalid/feed",
    }),
    { platformKey: "darwin-arm64", connectionId: 3 },
  );
  assert.deepEqual(snapSignal, {
    type: "desktop_release_latest",
    channel: "stable",
    reason: "connect_snapshot",
    platform: "darwin-arm64",
    version: "0.6.2",
    releaseDate: "2026-12-28T02:00:00Z",
    connectionId: 3,
  });
  assert.equal("url" in snapSignal, false);
  assert.equal("download_url" in snapSignal, false);
  assert.equal("feed_url" in snapSignal, false);

  // Valid release_published event
  const pubSignal = extractDesktopReleaseSignal(
    releaseEvent({ platform: "win32", version: "0.6.3", reason: "release_published" }),
    { platformKey: "win32", connectionId: 4 },
  );
  assert.equal(pubSignal.reason, "release_published");
  assert.equal(pubSignal.platform, "win32");
  assert.equal(pubSignal.version, "0.6.3");

  // Reject non-stable channel
  for (const badChannel of ["beta", "canary", "rc", "STABLE", "", null, undefined]) {
    assert.equal(
      extractDesktopReleaseSignal(releaseEvent({ channel: badChannel }), {
        platformKey: "darwin-arm64",
      }),
      null,
      `channel=${String(badChannel)} must be rejected`,
    );
  }

  // Reject wrong or legacy/ambiguous platform
  for (const badPlatform of ["win32", "darwin-x64", "darwin", "linux", ""]) {
    assert.equal(
      extractDesktopReleaseSignal(releaseEvent({ platform: badPlatform }), {
        platformKey: "darwin-arm64",
      }),
      null,
      `platform=${badPlatform} must be rejected on darwin-arm64`,
    );
  }

  // Reject invalid versions
  for (const badVersion of ["0.6.2-beta.1", "v0.6.2", "0.6", "latest", ""]) {
    assert.equal(
      extractDesktopReleaseSignal(releaseEvent({ version: badVersion }), {
        platformKey: "darwin-arm64",
      }),
      null,
      `version=${badVersion} must be rejected`,
    );
  }

  // Reject invalid event type or invalid reason
  assert.equal(
    extractDesktopReleaseSignal(releaseEvent({ type: "inbox_snapshot" }), {
      platformKey: "darwin-arm64",
    }),
    null,
  );
  assert.equal(
    extractDesktopReleaseSignal(releaseEvent({ reason: "manual_test" }), {
      platformKey: "darwin-arm64",
    }),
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
  assert.equal(bridge.platformKey, "darwin-arm64");
  await bridge.handleInboxEvent(
    releaseEvent({ version: "0.6.2", reason: "release_published" }),
    { connectionId: 9 },
  );
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].version, "0.6.2");
  assert.equal(forwarded[0].reason, "release_published");
  assert.equal(forwarded[0].channel, "stable");
  assert.equal(forwarded[0].connectionId, 9);
});

test("streamInbox buildInboxStreamRequest declares exact desktop_platform and preserves non-desktop compatibility", async () => {
  const streamInboxUrl = pathToFileURL(
    path.join(__dirname, "../src/lib/streamInbox.js"),
  ).href;
  const { buildInboxStreamRequest } = await import(streamInboxUrl);

  const macArm = buildInboxStreamRequest("darwin-arm64");
  assert.equal(macArm.path, "/core/chat/inbox/stream?desktop_platform=darwin-arm64");
  assert.equal(macArm.headers["X-Flops-Desktop-Platform"], "darwin-arm64");
  assert.deepEqual(JSON.parse(macArm.body), { desktop_platform: "darwin-arm64" });

  const win = buildInboxStreamRequest("win32");
  assert.equal(win.path, "/core/chat/inbox/stream?desktop_platform=win32");
  assert.equal(win.headers["X-Flops-Desktop-Platform"], "win32");

  // Non-desktop / unsupported platforms omit desktop_platform cleanly
  for (const nonDesktop of [null, undefined, "", "darwin", "linux"]) {
    const req = buildInboxStreamRequest(nonDesktop);
    assert.equal(req.path, "/core/chat/inbox/stream");
    assert.equal("X-Flops-Desktop-Platform" in req.headers, false);
    assert.equal(req.body, "{}");
  }
});

test("desktopUpdater enforces stable channel, exact platform, official semver, and triggers trusted feed check without touching feed URL", async () => {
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

  // Non-stable channel rejected
  const betaRes = await controller.handleServerRelease(
    releaseEvent({ channel: "beta", version: "0.9.0" }),
  );
  assert.equal(betaRes.accepted, false);
  assert.equal(betaRes.reason, "unsupported_channel");
  assert.equal(autoUpdater.checkCalls, 0);

  // Legacy 'darwin' platform rejected
  const legacyPlat = await controller.handleServerRelease(
    releaseEvent({ platform: "darwin", version: "0.9.0" }),
  );
  assert.equal(legacyPlat.accepted, false);
  assert.equal(legacyPlat.reason, "platform_mismatch");
  assert.equal(autoUpdater.checkCalls, 0);

  // Same version
  const sameRes = await controller.handleServerRelease(
    releaseEvent({ version: "0.6.1", reason: "connect_snapshot" }),
  );
  assert.equal(sameRes.accepted, false);
  assert.equal(sameRes.reason, "not_newer");
  assert.equal(autoUpdater.checkCalls, 0);

  // Older version
  const olderRes = await controller.handleServerRelease(
    releaseEvent({ version: "0.6.0", reason: "release_published" }),
  );
  assert.equal(olderRes.accepted, false);
  assert.equal(olderRes.reason, "not_newer");
  assert.equal(autoUpdater.checkCalls, 0);

  // Wrong platform
  const wrongPlat = await controller.handleServerRelease(
    releaseEvent({ platform: "darwin-x64", version: "0.6.9", reason: "release_published" }),
  );
  assert.equal(wrongPlat.accepted, false);
  assert.equal(wrongPlat.reason, "platform_mismatch");
  assert.equal(autoUpdater.checkCalls, 0);

  // Prerelease
  const preRes = await controller.handleServerRelease(
    releaseEvent({ version: "0.6.2-rc.1", reason: "release_published" }),
  );
  assert.equal(preRes.accepted, false);
  assert.equal(preRes.reason, "invalid_version");
  assert.equal(autoUpdater.checkCalls, 0);

  // Newer version (even with hostile url in payload) -> triggers trusted autoUpdater.checkForUpdates once, never calls setFeedURL
  const newerRes = await controller.handleServerRelease(
    releaseEvent({
      version: "0.6.2",
      reason: "connect_snapshot",
      url: "https://evil.invalid/hijack.zip",
    }),
  );
  assert.equal(newerRes.accepted, true);
  assert.equal(autoUpdater.checkCalls, 1);
  assert.equal(autoUpdater.setFeedUrlCalls, 0);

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
  const dupWhileDownloading = await controller.handleServerRelease(
    releaseEvent({ version: "0.6.2", reason: "connect_snapshot" }),
  );
  assert.equal(dupWhileDownloading.accepted, false);
  assert.equal(dupWhileDownloading.reason, "already_in_flight");
  assert.equal(autoUpdater.checkCalls, 1);

  // Download completes
  autoUpdater.emit("update-downloaded", { version: "0.6.2" });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().downloadedVersion, "0.6.2");
  assert.equal(controller.getState().progress.percent, 100);

  // Reconnect snapshot for same already-downloaded version must NOT re-download
  const dupAfterDownloaded = await controller.handleServerRelease(
    releaseEvent({ version: "0.6.2", reason: "connect_snapshot" }),
  );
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
  await controller.handleServerRelease(
    releaseEvent({ platform: "win32", version: "0.6.2", reason: "release_published" }),
  );
  autoUpdater.emit("update-available", { version: "0.6.2" });
  autoUpdater.emit("download-progress", { percent: 25 });
  assert.equal(autoUpdater.checkCalls, 1);

  // Mid-download, server publishes 0.6.3 -> queued, NOT parallel download
  const queued = await controller.handleServerRelease(
    releaseEvent({ platform: "win32", version: "0.6.3", reason: "release_published" }),
  );
  assert.equal(queued.queued, true);
  assert.equal(autoUpdater.checkCalls, 1);

  // When 0.6.2 completes, queued 0.6.3 automatically starts checking
  autoUpdater.emit("update-downloaded", { version: "0.6.2" });
  assert.equal(autoUpdater.checkCalls, 2);

  // Simulate metadata error BEFORE 0.6.3 starts downloading -> preserves already-downloaded 0.6.2!
  autoUpdater.emit("error", new Error("Temporary 503"));
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().downloadedVersion, "0.6.2");

  // Explicit retry for 0.6.3 where download actually starts then fails mid-download
  await controller.checkForUpdates({ source: "manual", force: true, targetVersion: "0.6.3" });
  autoUpdater.emit("update-available", { version: "0.6.3" });
  autoUpdater.emit("download-progress", { percent: 50 });
  autoUpdater.emit("error", new Error("Connection reset"));
  assert.equal(controller.getState().status, "error");
  assert.equal(controller.getState().downloadedVersion, "");
  assert.equal(controller.getState().canRetry, true);

  // Immediate reconnect snapshot for failed 0.6.3 respects retry backoff
  const backedOff = await controller.handleServerRelease(
    releaseEvent({ platform: "win32", version: "0.6.3", reason: "connect_snapshot" }),
  );
  assert.equal(backedOff.accepted, false);
  assert.equal(backedOff.reason, "retry_backoff");

  // After backoff elapses, reconnect snapshot automatically retries
  clock += INITIAL_RETRY_BACKOFF_MS + 1;
  const retried = await controller.handleServerRelease(
    releaseEvent({ platform: "win32", version: "0.6.3", reason: "connect_snapshot" }),
  );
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

test("main.js wires a single desktopUpdater controller across tray/normal IPC and menu without legacy silent-install or modal dialog", () => {
  const fs = require("node:fs");
  const mainSrc = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");

  assert.equal(mainSrc.includes("setupAutoUpdater"), false, "legacy setupAutoUpdater must be removed");
  assert.equal(mainSrc.includes("autoInstallOnAppQuit = true"), false, "autoInstallOnAppQuit=true must be removed");
  assert.equal(mainSrc.includes("退出 Flops 后将自动安装更新"), false, "legacy update-downloaded dialog must be removed");

  const ensureMatches = mainSrc.match(/function ensureDesktopUpdater\(/g) || [];
  assert.equal(ensureMatches.length, 1, "ensureDesktopUpdater must be defined once");
  const createMatches = mainSrc.match(/createDesktopUpdaterController\(/g) || [];
  assert.equal(createMatches.length, 1, "only one desktopUpdater controller factory call in main.js");
  assert.match(mainSrc, /configureAutoUpdater:\s*true/);
  assert.match(mainSrc, /emitLegacyEvents:\s*true/);

  const ipcPassMatches = mainSrc.match(/desktopUpdater:\s*updater/g) || [];
  assert.equal(ipcPassMatches.length, 2, "both tray-startup and normal registerIpcHandlers must receive the shared controller");
  assert.match(mainSrc, /desktopUpdater\.checkForUpdates\(\{\s*source:\s*"menu"\s*\}\)/);
});

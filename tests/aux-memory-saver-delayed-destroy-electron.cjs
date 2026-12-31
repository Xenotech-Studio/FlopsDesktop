"use strict";

/**
 * Isolated real Electron 45 regression test for Memory Saver delayed-`destroyed`
 * forget semantics, webpage self-close (`window.close()`), Main<->Aux migration,
 * and cross-origin iframe protection using ONLY `127.0.0.1` loopback (no 127.0.0.2).
 *
 * Cleans up ONLY its own newly-created temporary profile directory in `os.tmpdir()`.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");

if (process.env.AUX_MS_DELAYED_CHILD === "1") {
  const { app, BrowserWindow, screen, safeStorage, nativeTheme } = require("electron");
  const profileDir = process.env.AUX_MS_PROFILE_DIR;
  assert.ok(profileDir && profileDir.startsWith(os.tmpdir()), "must use isolated tmpdir profile");
  app.setPath("userData", profileDir);
  app.on("window-all-closed", () => {});

  // Route businessFetch strictly to our isolated local 127.0.0.1 loopback mock server
  // (never touching live Core or external network!).
  const businessNetPath = require.resolve(path.join(REPO_ROOT, "main/businessNetwork.js"));
  const realBusinessNet = require(businessNetPath);
  require.cache[businessNetPath].exports = {
    ...realBusinessNet,
    businessFetch: (url, opts) => fetch(url, opts),
  };

  const browserView = require(path.join(REPO_ROOT, "main/browserView.js"));
  const { createAuxWorkspaceManager } = require(path.join(REPO_ROOT, "main/auxWorkspaceManager.js"));
  const settings = require(path.join(REPO_ROOT, "main/settings.js"));

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitUntil(pred, timeoutMs = 8000, stepMs = 30, label = "condition") {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = await pred();
      if (v) return v;
      await wait(stepMs);
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  function startServer(handler) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(handler);
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve(srv));
    });
  }

  async function runChild() {
    const msApi = browserView.__memorySaverTest;
    assert.ok(msApi, "FLOPS_MEMORY_SAVER_E2E=1 must expose __memorySaverTest");

    const syncEvents = { upserts: [], removed: [], sharedCloses: [] };

    const frameSrv = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><p>cross-origin-frame-127.0.0.1-portB</p></body></html>");
    });
    const framePort = frameSrv.address().port;

    const mainSrv = await startServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      let body = "";
      req.on("data", (c) => { body += c.toString("utf8"); });
      req.on("end", () => {
        if (u.pathname === "/api/cobrowser/windows/sync" && req.method === "POST") {
          let parsed = {};
          try { parsed = JSON.parse(body || "{}"); } catch (_e) {}
          if (Array.isArray(parsed.upsert)) syncEvents.upserts.push(...parsed.upsert);
          if (Array.isArray(parsed.removed)) syncEvents.removed.push(...parsed.removed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (u.pathname.startsWith("/api/cobrowser/shared_tabs") && u.pathname.includes("close")) {
          syncEvents.sharedCloses.push({ path: u.pathname, body });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (u.pathname.startsWith("/api/cobrowser/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, windows: [], shared_tabs: [], bookmarks: [] }));
          return;
        }
        if (u.pathname === "/static-slow-unload") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Slow Unload Static</title></head><body>
            <p id="content">Static restorable document</p>
            <script>
              // Delay teardown on unload so closeWebContentsSafely(wc, 10) reliably times out
              // before Chromium finishes emitting 'destroyed' asynchronously!
              window.addEventListener('unload', () => {
                const until = Date.now() + 140;
                while (Date.now() < until) {}
              });
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/guarded") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Guarded Page</title></head><body>
            <p>Guarded page</p>
            <script>
              window.__guardActive = false;
              window.__onBeforeUnload = (e) => {
                if (!window.__guardActive) return;
                e.preventDefault();
                e.returnValue = '';
              };
              window.addEventListener('beforeunload', window.__onBeforeUnload);
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/cross-origin-frame-host") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Cross Origin Frame Host</title></head><body>
            <p>Host on port A</p>
            <label>Draft <input id="draft" value=""></label>
            <iframe src="http://127.0.0.1:${framePort}/frame"></iframe>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head><title>Normal Page</title></head><body><p>Normal page</p></body></html>");
      });
    });

    const origin = `http://127.0.0.1:${mainSrv.address().port}`;
    const mainWin = new BrowserWindow({
      show: false,
      width: 960,
      height: 680,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await mainWin.loadURL("about:blank");

    // Enable Memory Saver `test` mode (short idle thresholds) inside isolated profile only!
    settings.writeWindowCloseSetting({ cobrowserMemorySaverMode: "test", cobrowserMemorySaverExplicit: true });

    const auxWorkspace = createAuxWorkspaceManager();
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: REPO_ROOT });
    auxWorkspace.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      nativeTheme,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      fetchFn: fetch,
      stateFilePath: path.join(profileDir, "aux-workspace-state.json"),
      appRoot: REPO_ROOT,
    });

    await browserView.execCommand(
      "env.identify",
      { executorId: "dev-ms", serverBaseUrl: origin, accessToken: "tok-ms", userId: "alice-ms" },
      { origin: "user" },
    );

    const settleAndAgeWindowForMemorySaver = async (win) => {
      // Wait for trailing post-load title/favicon/navigation IPC bursts to settle so
      // `_memoryBackgroundActivity` is not refreshed mid-inspection during test setup!
      await wait(160);
      const oldWall = Date.now() - 3 * 60 * 60 * 1000;
      const oldMono = -3 * 60 * 60 * 1000;
      win.createdAt = oldWall;
      win._memoryBackgroundSince = oldMono;
      win._memoryLastUsedAt = oldMono;
      win._memoryDocumentSignalsReady = true;
      win._memoryDynamicContent = false;
      win._memoryUserInteraction = false;
      win._memoryFormInteraction = false;
      win._memoryUserEdits = false;
      win._memoryBackgroundActivity = false;
      win._memoryBackgroundActivityAt = oldMono;
    };

    try {
      // ── Scenario 1: Legacy v1 tab — Memory Saver timeout -> delayed `wc.once("destroyed")` MUST use `forget: false`!
      {
        const v1Id = "win-ms-v1-a111";
        const winV1 = msApi.createSession(v1Id, {
          url: `${origin}/static-slow-unload`,
          title: "Slow Unload V1",
          ownerConvId: "conv-ms-v1",
          active: false,
        });
        await waitUntil(() => !winV1.loading && String(winV1.view.webContents.getURL()).includes("/static-slow-unload"), 8000, 40, "v1 page loaded");
        await msApi.flushSync();
        await waitUntil(() => Number(winV1._syncedAt || 0) > 0, 5000, 30, "v1 synced to server");
        await settleAndAgeWindowForMemorySaver(winV1);
        const reasonsV1 = await msApi.protectionReasons(v1Id);
        assert.deepEqual(reasonsV1, [], `Scenario 1: v1 must have zero protectionReasons before release (got ${JSON.stringify(reasonsV1)})`);

        const releasedBefore = msApi.status().releasedCount;
        // Force closeTimeoutMs=10 while page's unload handler spins 140ms -> closeWebContentsSafely MUST time out!
        const releaseRes = await msApi.release(v1Id, { closeTimeoutMs: 10 });
        assert.equal(releaseRes, false, "Scenario 1: closeWebContentsSafely(10ms) must time out before slow unload completes");
        assert.equal(winV1._memoryReleasePendingClose, true, "Scenario 1: _memoryReleasePendingClose must stay true after timeout");

        // Now wait for Chromium's in-flight wc.close() to emit delayed `destroyed`!
        await waitUntil(() => !msApi.getSession(v1Id), 6000, 30, "v1 delayed destroyed cleanup");
        await msApi.flushSync();
        await wait(80);

        assert.equal(
          syncEvents.removed.includes(`dev-ms:${v1Id}`),
          false,
          `Scenario 1: delayed Memory Saver destroy MUST use forget:false (removed=${JSON.stringify(syncEvents.removed)})`,
        );
        assert.equal(
          msApi.status().releasedCount,
          releasedBefore + 1,
          "Scenario 1: delayed Memory Saver destroy must record releasedCount",
        );

        // Shadow tab remains cleanly restorable!
        const restoredV1 = msApi.restore(
          v1Id,
          { url: `${origin}/static-slow-unload`, title: "Slow Unload V1", ownerConvId: "conv-ms-v1" },
          "conv-ms-v1",
        );
        assert.ok(restoredV1 && msApi.getSession(v1Id), "Scenario 1: legacy v1 tab must restore cleanly after delayed release");
      }

      // ── Scenario 2: Shared v2 tab — Memory Saver timeout -> delayed `wc.once("destroyed")` MUST use `forget: false`!
      {
        const openedV2 = await browserView.execCommand(
          "sharedtab.open",
          {
            sharedTabId: "stab-ms-v2-1",
            instanceId: "stab-ms-v2-1:inst-ms-v2-1",
            generation: 1,
            canonicalRevision: 1,
            url: `${origin}/static-slow-unload`,
            ownerConversationId: "conv-ms-v2",
            activate: false,
          },
          { origin: "user", conversationId: "conv-ms-v2" },
        );
        assert.equal(openedV2.ok, true);
        const v2Id = openedV2.id;
        const winV2 = msApi.getSession(v2Id);
        assert.ok(winV2);
        await waitUntil(() => !winV2.loading && String(winV2.view.webContents.getURL()).includes("/static-slow-unload"), 8000, 40, "v2 page loaded");
        await settleAndAgeWindowForMemorySaver(winV2);

        const releasedBefore = msApi.status().releasedCount;
        const releaseRes = await msApi.release(v2Id, { closeTimeoutMs: 10 });
        assert.equal(releaseRes, false, "Scenario 2: v2 closeWebContentsSafely(10ms) must time out");
        await waitUntil(() => !msApi.getSession(v2Id), 6000, 30, "v2 delayed destroyed cleanup");
        await msApi.flushSync();
        await wait(80);

        assert.equal(syncEvents.sharedCloses.length, 0, "Scenario 2: v2 delayed Memory Saver destroy must NOT close shared tab on server");
        assert.equal(syncEvents.removed.includes(`dev-ms:${v2Id}`), false, "Scenario 2: v2 delayed Memory Saver destroy must NOT markWindowRemoved");
        assert.equal(msApi.status().releasedCount, releasedBefore + 1, "Scenario 2: v2 delayed release must increment releasedCount");
      }

      // ── Scenario 3: `will-prevent-unload` aborts Memory Saver -> later genuine `window.close()` DOES `forget: true`!
      {
        const guardId = "win-ms-guard-3";
        const winG = msApi.createSession(guardId, {
          url: `${origin}/guarded`,
          title: "Guarded V1",
          ownerConvId: "conv-ms-guard",
          active: false,
        });
        await waitUntil(() => !winG.loading && String(winG.view.webContents.getURL()).includes("/guarded"), 8000, 40, "guarded page loaded");
        await msApi.flushSync();
        await waitUntil(() => Number(winG._syncedAt || 0) > 0, 5000, 30, "guarded synced");
        await settleAndAgeWindowForMemorySaver(winG);

        // Activate real beforeunload listener AFTER page load, and trigger REAL closeWebContentsSafely!
        await winG.view.webContents.executeJavaScript("window.__guardActive = true; true;", true);
        const { closeWebContentsSafely } = require(path.join(REPO_ROOT, "main/cobrowserMemoryRelease.js"));
        winG._memoryReleasePendingClose = true;
        const safeCloseRes = await closeWebContentsSafely(winG.view.webContents, 1500);
        assert.equal(safeCloseRes, false, "Scenario 3: real beforeunload must block closeWebContentsSafely");
        assert.equal(winG._memoryReleasePendingClose, false, "Scenario 3: real will-prevent-unload must clear _memoryReleasePendingClose");
        assert.ok(msApi.getSession(guardId), "Scenario 3: guarded page remains alive");

        // Now turn off beforeunload guard and trigger genuine webpage self-close `window.close()`!
        await winG.view.webContents.executeJavaScript("window.__guardActive = false; window.close();", true).catch(() => {});
        await waitUntil(() => !msApi.getSession(guardId), 6000, 30, "guarded page self-closed");
        await msApi.flushSync();
        await waitUntil(() => syncEvents.removed.includes(`dev-ms:${guardId}`), 4000, 30, "genuine window.close() must forget:true on legacy v1");
      }

      // ── Scenario 4: Main <-> Aux migration NEVER destroys/forgets; Aux webpage self-close cleans up cleanly!
      {
        const migId = "win-aux-mig-4";
        const scId = "win-aux-sc-5";
        const winMig = msApi.createSession(migId, {
          url: `${origin}/normal-mig`,
          title: "Migrate Page",
          ownerConvId: "conv-aux-a",
          active: true,
        });
        const winSc = msApi.createSession(scId, {
          url: `${origin}/normal-sc`,
          title: "Self Close Aux Page",
          ownerConvId: "conv-aux-b",
          active: false,
        });
        await waitUntil(() => !winMig.loading && !winSc.loading, 8000, 40, "aux migration tabs loaded");
        await msApi.flushSync();
        const origWcId = winMig.view.webContents.id;
        await winMig.view.webContents.executeJavaScript("window.__migToken = 'stay-alive-42'; true;");

        // Detach Main -> Aux, then Reclaim Aux -> Main!
        const detMig = auxWorkspace.detachOrMoveItem({
          kind: "cobrowser",
          itemId: migId,
          ownerConversationId: "conv-aux-a",
          title: "Migrate Page",
          url: `${origin}/normal-mig`,
          activateWindow: false,
        });
        assert.equal(detMig.ok, true);
        const detSc = auxWorkspace.detachOrMoveItem({
          kind: "cobrowser",
          itemId: scId,
          ownerConversationId: "conv-aux-b",
          targetAuxWindowId: detMig.auxWindowId,
          title: "Self Close Aux Page",
          url: `${origin}/normal-sc`,
          activateWindow: false,
        });
        assert.equal(detSc.ok, true);

        const recMig = auxWorkspace.reclaimItemToMain({ itemKey: detMig.itemKey, activateInMain: false });
        assert.equal(recMig.ok, true);
        assert.ok(msApi.getSession(migId), "Scenario 4: migrated tab must stay alive");
        assert.equal(msApi.getSession(migId).view.webContents.id, origWcId, "Scenario 4: same WebContents ID across Main->Aux->Main");
        assert.equal(await msApi.getSession(migId).view.webContents.executeJavaScript("window.__migToken"), "stay-alive-42");
        assert.equal(syncEvents.removed.includes(`dev-ms:${migId}`), false, "Scenario 4: migration must NEVER markWindowRemoved");

        // Now self-close `scId` inside Aux via real Chromium `window.close()`!
        await winSc.view.webContents.executeJavaScript("window.close()").catch(() => {});
        await waitUntil(() => !msApi.getSession(scId) && !auxWorkspace.getGlobalSnapshot().placements[detSc.itemKey], 6000, 30, "aux self-close removed");
        await msApi.flushSync();
        await waitUntil(() => syncEvents.removed.includes(`dev-ms:${scId}`), 4000, 30, "aux webpage self-close must forget:true");
        assert.ok(msApi.getSession(migId), "Scenario 4: migrated tab in conv-aux-a unaffected");
      }

      // ── Scenario 5: Real Memory Saver cross-origin iframe + unsaved form edit protection on 127.0.0.1:<portA> & 127.0.0.1:<portB> (no 127.0.0.2!)
      {
        const xId = "win-ms-xorigin-6";
        const winX = msApi.createSession(xId, {
          url: `${origin}/cross-origin-frame-host`,
          title: "Cross Origin Frame Host",
          ownerConvId: "conv-ms-xorigin",
          active: false,
        });
        await waitUntil(
          () => !winX.loading && (winX.view.webContents.mainFrame?.framesInSubtree || []).some((f) => String(f.url || "").startsWith(`http://127.0.0.1:${framePort}/`)),
          8000,
          40,
          "cross-origin iframe loaded on 127.0.0.1:portB",
        );
        await msApi.flushSync();
        await waitUntil(() => Number(winX._syncedAt || 0) > 0, 5000, 30, "xorigin tab synced");
        const frameUrls = winX.view.webContents.mainFrame.framesInSubtree.map((f) => f.url);
        assert.ok(frameUrls.some((u) => u.startsWith(`http://127.0.0.1:${framePort}/`)), "cross-origin subframe on distinct 127.0.0.1 port present");

        // Enter an unsaved draft into #draft -> Memory Saver MUST protect this tab from release!
        await winX.view.webContents.executeJavaScript(`
          const inp = document.querySelector('#draft');
          inp.focus();
          inp.value = 'unsaved user draft';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          true;
        `);
        await settleAndAgeWindowForMemorySaver(winX);
        const reasons = await msApi.protectionReasons(xId);
        assert.ok(
          reasons.includes("user-edits") || reasons.includes("form-interaction"),
          `Scenario 5: unsaved form edit must protect tab from Memory Saver (got ${JSON.stringify(reasons)})`,
        );
        assert.equal(await msApi.release(xId), false, "Scenario 5: protected form tab must not be released");
        assert.ok(msApi.getSession(xId), "Scenario 5: protected form tab must remain alive");
      }

      // ── Scenario 6 (boundary1_L9098_race): closeWebContentsSafely times out AND wc becomes destroyed
      //    BEFORE releaseMemoryCandidate's await microtask resumes -> MUST complete with forget:false
      //    and increment releasedCount (NEVER misclassify as forget:true!)
      {
        const b1Id = "win-ms-boundary1-7";
        const winB1 = msApi.createSession(b1Id, {
          url: `${origin}/normal-b1`,
          title: "Boundary1 Race V1",
          ownerConvId: "conv-ms-b1",
          active: false,
        });
        await waitUntil(() => !winB1.loading && String(winB1.view.webContents.getURL()).includes("/normal-b1"), 8000, 40, "b1 page loaded");
        await msApi.flushSync();
        await waitUntil(() => Number(winB1._syncedAt || 0) > 0, 5000, 30, "b1 synced");
        await settleAndAgeWindowForMemorySaver(winB1);
        assert.deepEqual(await msApi.protectionReasons(b1Id), [], "Scenario 6: b1 eligible");

        const wc = winB1.view.webContents;
        const origIsDestroyed = wc.isDestroyed.bind(wc);
        const origOnce = wc.once.bind(wc);
        const origSetTimeout = global.setTimeout;
        // 100% deterministic real-Chromium reproduction of `boundary1_L9098_race`:
        // Synchronously inside real Chromium's `destroyed` event (when `origIsDestroyed()` is
        // already `true`, `browserView`'s `setImmediate` is queued, and `windows.get(b1Id) === winB1`),
        // fire closeWebContentsSafely's timeout callback with `wc.isDestroyed()` returning `false` once.
        // The Promise microtask then resumes `releaseMemoryCandidate` BEFORE `setImmediate` with:
        //   closed === false, REAL wc.isDestroyed() === true, REAL windows.get(b1Id) === winB1!
        let capturedTimerFn = null;
        let suppressedCloseListener = false;
        let fakedTimeoutFalseOnce = false;
        global.setTimeout = (fn, ms, ...rest) => {
          if (ms === 123 && !capturedTimerFn) {
            capturedTimerFn = fn;
            global.setTimeout = origSetTimeout;
            return origSetTimeout(() => {}, 60000);
          }
          return origSetTimeout(fn, ms, ...rest);
        };
        wc.once = (ev, fn) => {
          if (ev === "destroyed" && !suppressedCloseListener) {
            suppressedCloseListener = true;
            wc.once = origOnce;
            origOnce("destroyed", () => {
              if (capturedTimerFn) {
                const fnToRun = capturedTimerFn;
                capturedTimerFn = null;
                fnToRun();
              }
            });
            return wc;
          }
          return origOnce(ev, fn);
        };
        wc.isDestroyed = () => {
          if (suppressedCloseListener && !fakedTimeoutFalseOnce && origIsDestroyed()) {
            fakedTimeoutFalseOnce = true;
            wc.isDestroyed = origIsDestroyed;
            return false;
          }
          return origIsDestroyed();
        };
        const releasedBefore = msApi.status().releasedCount;
        const b1Ret = await msApi.release(b1Id, { closeTimeoutMs: 123 });
        global.setTimeout = origSetTimeout;
        assert.equal(suppressedCloseListener, true, "Scenario 6: boundary1 race hook must have armed");
        assert.equal(fakedTimeoutFalseOnce, true, "Scenario 6: boundary1 timeout-vs-isDestroyed race must have triggered");
        assert.equal(b1Ret, true, "Scenario 6: release() must complete Memory Saver release when wc isDestroyed during timeout boundary");
        await waitUntil(() => !msApi.getSession(b1Id), 6000, 30, "b1 cleaned up");
        await msApi.flushSync();
        await wait(80);
        assert.equal(
          syncEvents.removed.includes(`dev-ms:${b1Id}`),
          false,
          `Scenario 6 (boundary1_L9098_race): MUST NEVER send forget:true removal (removed=${JSON.stringify(syncEvents.removed)})`,
        );
        assert.equal(msApi.status().releasedCount, releasedBefore + 1, "Scenario 6: releasedCount must increment by 1");
      }

      // ── Scenario 7: SPA `did-navigate-in-page` (history.pushState) & throwing `wc.close()` MUST clear `_memoryReleasePendingClose`!
      {
        const spaId = "win-ms-spa-8";
        const winSpa = msApi.createSession(spaId, {
          url: `${origin}/normal-spa`,
          title: "SPA Reset V1",
          ownerConvId: "conv-ms-spa",
          active: false,
        });
        await waitUntil(() => !winSpa.loading && String(winSpa.view.webContents.getURL()).includes("/normal-spa"), 8000, 40, "spa page loaded");
        await msApi.flushSync();
        await waitUntil(() => Number(winSpa._syncedAt || 0) > 0, 5000, 30, "spa synced");
        await settleAndAgeWindowForMemorySaver(winSpa);

        // 7a) Synchronous throw from wc.close() during release() MUST clear `_memoryReleasePendingClose`!
        const wc = winSpa.view.webContents;
        const origClose = wc.close.bind(wc);
        wc.close = () => { throw new Error("injected_close_throw"); };
        const throwRes = await msApi.release(spaId, { closeTimeoutMs: 200 });
        wc.close = origClose;
        assert.equal(throwRes, false);
        assert.equal(winSpa._memoryReleasePendingClose, false, "Scenario 7a: wc.close() throw MUST clear _memoryReleasePendingClose");

        // 7b) SPA history.pushState (`did-navigate-in-page`) MUST clear `_memoryReleasePendingClose`!
        winSpa._memoryReleasePendingClose = true;
        await wc.executeJavaScript("history.pushState({}, '', '/normal-spa-pushed'); true;");
        await waitUntil(() => !winSpa._memoryReleasePendingClose, 4000, 30, "Scenario 7b: did-navigate-in-page clears _memoryReleasePendingClose");
        // Verify subsequent genuine window.close() forgets cleanly!
        await wc.executeJavaScript("window.close();").catch(() => {});
        await waitUntil(() => !msApi.getSession(spaId), 6000, 30, "spa self-closed");
        await msApi.flushSync();
        await waitUntil(() => syncEvents.removed.includes(`dev-ms:${spaId}`), 4000, 30, "Scenario 7b: post-SPA window.close() must forget:true");
      }

      console.log("PASS: aux-memory-saver-delayed-destroy-electron (7/7: v1 & v2 delayed timeout forget:false, real beforeunload -> window.close forget:true, Main<->Aux migration, cross-origin 127.0.0.1 form protection, boundary1_L9098_race, SPA did-navigate-in-page & close() throw reset)");
    } finally {
      auxWorkspace.beginAppQuit("test-done");
      auxWorkspace.destroyAll();
      if (!mainWin.isDestroyed()) mainWin.destroy();
      try { mainSrv.closeAllConnections?.(); } catch (_e) {}
      try { frameSrv.closeAllConnections?.(); } catch (_e) {}
      await new Promise((r) => mainSrv.close(r));
      await new Promise((r) => frameSrv.close(r));
    }
  }

  app.whenReady()
    .then(runChild)
    .then(() => app.exit(0))
    .catch((err) => {
      console.error("AUX_MS_DELAYED_E2E_FAIL:", err);
      app.exit(1);
    });
  return;
}

// ── Parent orchestrator: create isolated tmpdir, run Electron 45, clean up own tmpdir!
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-ms-delayed-e2e-"));
const child = spawn(path.join(REPO_ROOT, "node_modules/.bin/electron"), [__filename], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    FLOPS_MEMORY_SAVER_E2E: "1",
    AUX_MS_DELAYED_CHILD: "1",
    AUX_MS_PROFILE_DIR: profileDir,
    NO_PROXY: "127.0.0.1,localhost",
    http_proxy: "",
    https_proxy: "",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
  },
});

child.on("exit", (code, signal) => {
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_e) {}
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});

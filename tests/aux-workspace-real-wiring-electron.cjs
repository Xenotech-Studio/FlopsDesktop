"use strict";

/**
 * REAL TWO-PROCESS isolated Electron 45 E2E test for production wiring of:
 *   main/browserView.js + main/auxWorkspaceManager.js + main/auxWorkspaceState.js +
 *   main/auxWorkspaceStateStore.js + main/auxWorkspaceRestore.js + main/cobrowserProxy.js
 *
 * Isolation & safety guarantees:
 *  - Parent spawns separate child Electron OS processes (`--phase=1`, `--phase=2`, `--phase=3`)
 *    sharing an isolated `os.tmpdir()` `userData` directory and a local `127.0.0.1:0` mock server.
 *  - NEVER touches live user FlopsDesktop files, real accounts, or running user windows.
 *  - ZERO file/directory deletions anywhere in this script.
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

function getArg(prefix) {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : "";
}

const PHASE = getArg("--phase=");

// ═══════════════════════════════════════════════════════════════════════════
// CHILD PROCESS MODES (`--phase=1`, `--phase=2`, `--phase=3`)
// ═══════════════════════════════════════════════════════════════════════════
if (PHASE) {
  const userDataDir = getArg("--user-data-dir=");
  const baseUrl = getArg("--server-url=");
  assert.ok(userDataDir && baseUrl, "child requires --user-data-dir and --server-url");

  const { app, BrowserWindow, screen, safeStorage, ipcMain, nativeTheme, powerMonitor } = require("electron");
  app.setPath("userData", userDataDir);
  app.on("window-all-closed", () => {});

  const browserView = require("../main/browserView");
  const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");
  const store = require("../main/auxWorkspaceStateStore");

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitUntil = async (fn, timeoutMs = 8000, stepMs = 40) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const val = fn();
      if (val) return val;
      await wait(stepMs);
    }
    return fn();
  };

  async function runChild() {
    const mainWin = new BrowserWindow({
      width: 900,
      height: 660,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    await mainWin.loadURL("data:text/html,<html><body>main-host</body></html>");

    const appRoot = path.resolve(__dirname, "..");
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot });
    const auxWorkspace = createAuxWorkspaceManager();
    auxWorkspace.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      ipcMain,
      nativeTheme,
      powerMonitor,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      fetchFn: fetch,
      appRoot,
      useStaticAuxShell: true,
      effectiveAppearanceIsDark: () => false,
      restoreRetryDelaysMs: [120, 240],
    });
    browserView.registerIpcHandlers(ipcMain);
    auxWorkspace.registerIpcHandlers(ipcMain);

    const stateFile = path.join(userDataDir, store.AUX_WORKSPACE_STATE_FILENAME);
    const scopeAlice = store.buildAuxScopeKey({ serverBaseUrl: baseUrl, userId: "alice", deviceId: "mac-local" });
    const wa = screen.getPrimaryDisplay().workArea;

    if (PHASE === "1") {
      // Authenticate Alice via real browserView env.identify!
      await browserView.execCommand(
        "env.identify",
        { executorId: "mac-local", serverBaseUrl: baseUrl, accessToken: "tok-alice", userId: "alice" },
        { origin: "user" },
      );

      // 1) Create real shared_v2 tabs in browserView via sharedtab.open
      const r1 = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-1",
          instanceId: "stab-1:inst-11111111",
          generation: 1,
          canonicalRevision: 1,
          url: `${baseUrl}/page/v1`,
          ownerConversationId: "conv-1",
          activate: false,
        },
        { origin: "user", conversationId: "conv-1" },
      );
      assert.equal(r1.ok, true);

      const r2 = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-2",
          instanceId: "stab-2:inst-22222222",
          generation: 1,
          canonicalRevision: 1,
          url: `${baseUrl}/page/v2`,
          ownerConversationId: "conv-1",
          activate: false,
        },
        { origin: "user", conversationId: "conv-1" },
      );
      assert.equal(r2.ok, true);

      const r3 = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-3",
          instanceId: "stab-3:inst-33333333",
          generation: 1,
          canonicalRevision: 1,
          url: `${baseUrl}/page/c2`,
          ownerConversationId: "conv-2",
          activate: false,
        },
        { origin: "user", conversationId: "conv-2" },
      );
      assert.equal(r3.ok, true);

      const r4 = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-4",
          instanceId: "stab-4:inst-44444444",
          generation: 1,
          canonicalRevision: 1,
          url: `${baseUrl}/page/c2-max`,
          ownerConversationId: "conv-2",
          activate: false,
        },
        { origin: "user", conversationId: "conv-2" },
      );
      assert.equal(r4.ok, true);

      // 2) Create an unsynced ordinary webpage (B4: metaSyncedAt=0, !sharedTabId)
      const rUnsynced = await browserView.execCommand(
        "tab.new",
        { url: `${baseUrl}/page/unsynced-ordinary` },
        { origin: "user", conversationId: "conv-1" },
      );
      assert.equal(rUnsynced.ok, true);

      // 3) Detach into 3 REAL aux windows!
      const b1 = { x: wa.x + 80, y: wa.y + 60, width: 900, height: 660 };
      const b2 = { x: wa.x + 170, y: wa.y + 110, width: 860, height: 620 };
      const b3 = { x: wa.x + 240, y: wa.y + 140, width: 800, height: 580 };

      const d1 = auxWorkspace.detachOrMoveItem({
        kind: "cobrowser",
        itemId: r1.id,
        ownerConversationId: "conv-1",
        targetBounds: b1,
        activateWindow: false,
      });
      assert.equal(d1.ok, true);
      const aux1 = d1.auxWindowId;

      assert.equal(
        auxWorkspace.detachOrMoveItem({
          kind: "cobrowser",
          itemId: r2.id,
          ownerConversationId: "conv-1",
          targetAuxWindowId: aux1,
          activateWindow: false,
        }).ok,
        true,
      );
      assert.equal(
        auxWorkspace.detachOrMoveItem({
          kind: "cobrowser",
          itemId: rUnsynced.id,
          ownerConversationId: "conv-1",
          targetAuxWindowId: aux1,
          activateWindow: false,
        }).ok,
        true,
      );
      // Also dock a local ordinary blank tab into aux1 (via real tab.new localFirst + dockCreatedTabInAux behavior)
      const rLocalBlank = await browserView.execCommand(
        "tab.new",
        { url: "flops://newtab", localFirst: true },
        { origin: "user", conversationId: "conv-1" },
      );
      assert.equal(rLocalBlank.ok, true);
      // Use internal state placement + zoom just like aux:new-tab does
      assert.equal(
        auxWorkspace.__state.placeItemInAux({
          kind: "cobrowser",
          itemId: rLocalBlank.id,
          ownerConversationId: "conv-1",
          targetAuxWindowId: aux1,
          url: "flops://newtab",
          canLosslessTransfer: true,
          activateInAux: false,
        }).ok,
        true,
      );
      // Also add conv-2's stab-3 into aux1 so aux1 is a real multi-conversation window!
      assert.equal(
        auxWorkspace.detachOrMoveItem({
          kind: "cobrowser",
          itemId: r3.id,
          ownerConversationId: "conv-2",
          targetAuxWindowId: aux1,
          activateWindow: false,
        }).ok,
        true,
      );
      // Set conv-1 active tab to r1 (stab-1) and displayed conv to conv-1
      auxWorkspace.__state.selectInnerTabInAux(aux1, `cobrowser:${r1.id}`);
      browserView.setAuxHostZoom(aux1, 1.25);

      // Aux W2: single-tab window, set custom normal bounds and MAXIMIZE it!
      const d2 = auxWorkspace.detachOrMoveItem({
        kind: "cobrowser",
        itemId: r4.id,
        ownerConversationId: "conv-2",
        targetBounds: b2,
        activateWindow: false,
      });
      assert.equal(d2.ok, true);
      const aux2 = d2.auxWindowId;
      const bw2 = auxWorkspace.getHostBrowserWindow(aux2);
      await wait(120);
      bw2.maximize();
      await wait(180);

      // Aux W3: create then MANUALLY CLOSE before quitting -> MUST NOT resurrect in Phase 2!
      const rManual = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-manual",
          instanceId: "stab-manual:inst-55555555",
          generation: 1,
          canonicalRevision: 1,
          url: `${baseUrl}/page/manual-close`,
          ownerConversationId: "conv-2",
          activate: false,
        },
        { origin: "user", conversationId: "conv-2" },
      );
      assert.equal(rManual.ok, true);
      const d3 = auxWorkspace.detachOrMoveItem({
        kind: "cobrowser",
        itemId: rManual.id,
        ownerConversationId: "conv-2",
        targetBounds: b3,
        activateWindow: false,
      });
      assert.equal(d3.ok, true);
      const bw3 = auxWorkspace.getHostBrowserWindow(d3.auxWindowId);
      const closed3 = new Promise((res) => bw3.once("closed", res));
      bw3.close();
      await closed3;
      await wait(80);

      // Verify W2 (CRITICAL!): Account switch Alice -> Bob -> Alice MUST NOT wipe Alice's snapshot when _iconScopeRevoked is set!
      await browserView.execCommand(
        "env.identify",
        { executorId: "mac-local", serverBaseUrl: baseUrl, accessToken: "tok-bob", userId: "bob" },
        { origin: "user" },
      );
      await wait(100);
      const aliceDiskAfterSwitch = store.readAuxScopeWindows(stateFile, scopeAlice);
      assert.equal(aliceDiskAfterSwitch.length, 2, "W2: switching Alice -> Bob must flush Alice BEFORE _iconScopeRevoked and preserve 2 windows!");
      assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0, "Old Alice aux windows must be closed on Bob login!");

      // Switch back to Alice in Phase 1 -> Alice's 2 aux windows restore cleanly!
      await browserView.execCommand(
        "env.identify",
        { executorId: "mac-local", serverBaseUrl: baseUrl, accessToken: "tok-alice", userId: "alice" },
        { origin: "user" },
      );
      await waitUntil(() => auxWorkspace.getGlobalSnapshot().auxWindows.length === 2, 3000);
      assert.equal(
        auxWorkspace.getGlobalSnapshot().auxWindows.length,
        2,
        `Alice restore after Bob switch failed; status=${JSON.stringify(auxWorkspace.getPersistenceStatus())} disk=${JSON.stringify(store.readAuxScopeWindows(stateFile, scopeAlice))}`,
      );

      // REAL APP QUIT SEQUENCE: beginAppQuit() BEFORE Electron closes BrowserWindows!
      auxWorkspace.beginAppQuit("before-quit");
      for (const bw of BrowserWindow.getAllWindows()) {
        if (!bw.isDestroyed()) {
          const closed = new Promise((res) => bw.once("closed", res));
          bw.close();
          await closed;
        }
      }
      auxWorkspace.destroyAll();
      browserView.destroyAll();

      const savedOnDisk = store.readAuxScopeWindows(stateFile, scopeAlice);
      assert.equal(savedOnDisk.length, 2, "Real quit must preserve 2 aux windows on disk!");
      console.log("PHASE1_OK");
      app.exit(0);
      return;
    }

    if (PHASE === "2") {
      // BRAND-NEW ELECTRON OS PROCESS: cold boot, zero in-memory state!
      assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, 0);

      // Trigger real env.identify (just like cobrowserProxy:setAuth -> onRendererAuth does on app startup!)
      await browserView.execCommand(
        "env.identify",
        { executorId: "mac-local", serverBaseUrl: baseUrl, accessToken: "tok-alice", userId: "alice" },
        { origin: "user" },
      );

      await waitUntil(() => auxWorkspace.getGlobalSnapshot().auxWindows.length === 2, 8000);
      await wait(250);

      const gsnap = auxWorkspace.getGlobalSnapshot();
      assert.equal(gsnap.auxWindows.length, 2, "Phase 2 must restore exactly 2 aux windows (manually closed W3 must not resurrect)");

      const multiWin = gsnap.auxWindows.find((w) => w.conversations.length === 2);
      const maxWin = gsnap.auxWindows.find((w) => w.conversations.length === 1);
      assert.ok(multiWin, "Multi-conversation aux window must be restored");
      assert.ok(maxWin, "Maximized single-conversation aux window must be restored");

      // Verify zoom, multi-conv order, displayed conv, updated URL, remote-instance-closed exclusion, local_newtab & unsynced_local_page!
      assert.equal(auxWorkspace.getHostZoom(multiWin.auxWindowId), 1.25);
      assert.equal(multiWin.displayedConversationId, "conv-1");
      assert.deepEqual(multiWin.conversations.map((c) => c.conversationId), ["conv-1", "conv-2"]);

      const c1Items = multiWin.items;
      // stab-2 was closed on mac-local via /instances/close between Phase 1 & Phase 2 -> excluded!
      // stab-1 (updated URL) + unsynced_local_page + local_newtab survive in original order!
      assert.equal(c1Items.length, 3, `Expected 3 surviving items in conv-1, got ${JSON.stringify(c1Items.map((i) => i.itemId))}`);
      assert.equal(c1Items[0].meta.sharedTabId, "stab-1");
      assert.equal(browserView.getAuxWindowSummary(c1Items[0].itemId)?.url, `${baseUrl}/page/v1-updated`);
      assert.equal(c1Items.some((i) => i.meta?.sharedTabId === "stab-2"), false, "stab-2 (instance closed on mac-local) must NOT restore");
      assert.equal(c1Items.some((i) => browserView.getAuxWindowSummary(i.itemId)?.url === `${baseUrl}/page/unsynced-ordinary`), true, "B4: unsynced ordinary webpage must restore");
      assert.equal(c1Items.some((i) => browserView.getAuxWindowSummary(i.itemId)?.special === "newtab"), true, "local_newtab must restore as local blank tab");

      // Verify maximized window restored maximized!
      const bwMax = auxWorkspace.getHostBrowserWindow(maxWin.auxWindowId);
      assert.equal(bwMax.isMaximized(), true, "Aux W2 must restore maximized");

      auxWorkspace.beginAppQuit("phase2-exit");
      auxWorkspace.destroyAll();
      browserView.destroyAll();
      console.log("PHASE2_OK");
      app.exit(0);
      return;
    }

    if (PHASE === "3") {
      // N5 CHECK: Old unpatched server returns HTTP 404 on /api/cobrowser/restore-authority!
      // Cold Electron process MUST NOT fall back to legacy /shared_tabs or /windows,
      // MUST NOT delete persisted disk records, and MUST flag unsupportedAuthorityEndpoint!
      const beforeDisk = store.readAuxScopeWindows(stateFile, scopeAlice);
      assert.equal(beforeDisk.length, 2);

      await browserView.execCommand(
        "env.identify",
        { executorId: "mac-local", serverBaseUrl: baseUrl, accessToken: "tok-alice", userId: "alice" },
        { origin: "user" },
      );
      await wait(450);

      const status = auxWorkspace.getPersistenceStatus();
      assert.equal(status.unsupportedAuthorityEndpoint, true, "N5: must flag unsupportedAuthorityEndpoint on old server 404");
      assert.equal(status.pendingWindowCount, 2, "N5: must retain all pending windows on old server 404");
      const afterDisk = store.readAuxScopeWindows(stateFile, scopeAlice);
      assert.equal(afterDisk.length, 2, "N5: old server 404 MUST NOT delete persisted aux windows!");

      auxWorkspace.beginAppQuit("phase3-exit");
      auxWorkspace.destroyAll();
      browserView.destroyAll();
      console.log("PHASE3_OK");
      app.exit(0);
      return;
    }
  }

  app.whenReady()
    .then(runChild)
    .catch((err) => {
      console.error(`PHASE ${PHASE} FAILED:`, err);
      app.exit(1);
    });
} else {
  // ═══════════════════════════════════════════════════════════════════════════
  // PARENT ORCHESTRATOR: starts local mock server + runs 3 cold Electron processes
  // ═══════════════════════════════════════════════════════════════════════════
  async function runParent() {
    const isolatedUserData = fs.mkdtempSync(path.join(os.tmpdir(), "flops-aux-real-2proc-"));
    let authoritativeLists = true;
    let phaseMode = "phase1";
    const apiCalls = [];

    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url, "http://127.0.0.1");
      apiCalls.push({ phase: phaseMode, method: req.method, path: parsed.pathname });

      if (parsed.pathname.startsWith("/page/")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>${parsed.pathname}</title></head><body>${parsed.pathname}</body></html>`);
        return;
      }
      if (/^\/api\/conversations\/[^/]+\/meta$/.test(parsed.pathname)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "conv", title: "Alive" }));
        return;
      }
      if (parsed.pathname === "/api/cobrowser/restore-authority" && req.method === "GET") {
        const cid = parsed.searchParams.get("conversation_id") || "";
        if (!authoritativeLists || phaseMode === "phase3") {
          // Old server does not implement /api/cobrowser/restore-authority -> HTTP 404!
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "Not Found" }));
          return;
        }
        let rows = [];
        if (cid === "conv-1") {
          rows = [
            {
              shared_tab_id: "stab-1",
              generation: 1,
              canonical_url: phaseMode === "phase2" ? `http://127.0.0.1:${port}/page/v1-updated` : `http://127.0.0.1:${port}/page/v1`,
              canonical_revision: phaseMode === "phase2" ? 2 : 1,
              title: "Tab 1",
              instances: [{ device_id: "mac-local", instance_id: "stab-1:inst-11111111" }],
            },
            {
              shared_tab_id: "stab-2",
              generation: 1,
              canonical_url: `http://127.0.0.1:${port}/page/v2`,
              canonical_revision: 1,
              title: "Tab 2",
              // In Phase 2, mac-local's instance was closed via /instances/close -> only dev-other remains!
              instances: phaseMode === "phase2"
                ? [{ device_id: "dev-other", instance_id: "stab-2:inst-other" }]
                : [{ device_id: "mac-local", instance_id: "stab-2:inst-22222222" }],
            },
          ];
        } else if (cid === "conv-2") {
          rows = [
            {
              shared_tab_id: "stab-3",
              generation: 1,
              canonical_url: `http://127.0.0.1:${port}/page/c2`,
              canonical_revision: 1,
              title: "Tab 3",
              instances: [{ device_id: "mac-local", instance_id: "stab-3:inst-33333333" }],
            },
            {
              shared_tab_id: "stab-4",
              generation: 1,
              canonical_url: `http://127.0.0.1:${port}/page/c2-max`,
              canonical_revision: 1,
              title: "Tab 4",
              instances: [{ device_id: "mac-local", instance_id: "stab-4:inst-44444444" }],
            },
          ];
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          storage_verified: true,
          shared_tabs: rows,
          windows: [],
        }));
        return;
      }
      if (parsed.pathname === "/api/cobrowser/shared_tabs" || parsed.pathname === "/api/cobrowser/windows") {
        // Guardrail: restore MUST NEVER fall back to legacy /shared_tabs or /windows!
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Legacy list endpoint must NOT be called during restore" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    let port = 0;
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        port = server.address().port;
        resolve();
      });
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const electronBin = path.resolve(__dirname, "../node_modules/.bin/electron");

    function runPhase(phase) {
      return new Promise((resolve, reject) => {
        const child = spawn(
          electronBin,
          [__filename, `--phase=${phase}`, `--user-data-dir=${isolatedUserData}`, `--server-url=${baseUrl}`],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        child.stderr.on("data", (d) => { stderr += String(d); });
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch (_e) {}
          reject(new Error(`Phase ${phase} timed out\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        }, 30000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            console.error(`=== PHASE ${phase} STDOUT ===\n${stdout}`);
            console.error(`=== PHASE ${phase} STDERR ===\n${stderr}`);
            reject(new Error(`Phase ${phase} exited with status ${code}`));
            return;
          }
          try {
            assert.ok(stdout.includes(`PHASE${phase}_OK`), `Phase ${phase} missing OK marker:\n${stdout}`);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });
    }

    try {
      phaseMode = "phase1";
      authoritativeLists = true;
      await runPhase("1");

      phaseMode = "phase2";
      authoritativeLists = true;
      await runPhase("2");

      // Verify Phase 2 made ZERO mutating HTTP calls to server!
      const phase2Mutating = apiCalls.filter((c) => c.phase === "phase2" && c.method !== "GET");
      assert.deepEqual(phase2Mutating, [], `Phase 2 restore must be strictly read-only, got: ${JSON.stringify(phase2Mutating)}`);

      phaseMode = "phase3";
      authoritativeLists = false; // Old server returning 404 on /api/cobrowser/restore-authority!
      await runPhase("3");

      // Verify ZERO calls to legacy /api/cobrowser/shared_tabs or /api/cobrowser/windows across ALL phases!
      const legacyCalls = apiCalls.filter(
        (c) => c.path === "/api/cobrowser/shared_tabs" || c.path === "/api/cobrowser/windows",
      );
      assert.deepEqual(legacyCalls, [], `Restore must NEVER call legacy list endpoints, got: ${JSON.stringify(legacyCalls)}`);

      console.log("ALL REAL TWO-PROCESS ELECTRON WIRING E2E PASSED (Phase 1 -> Phase 2 -> Phase 3 N5)!");
    } finally {
      await new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      });
    }
  }

  runParent().catch((err) => {
    console.error("REAL TWO-PROCESS E2E FAILED:", err);
    process.exit(1);
  });
}

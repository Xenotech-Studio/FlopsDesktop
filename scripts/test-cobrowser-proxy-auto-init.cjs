#!/usr/bin/env node
"use strict";

/**
 * Focused hidden Electron E2E verification for account-level first-time Auto auto-initialization,
 * concurrent two-client boot safety, non-first-time guards, and cross-client user-level activation sync.
 */

const { app, BrowserWindow, ipcMain, webContents, session } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

const profile = app.commandLine.getSwitchValue("user-data-dir");
assert.ok(profile && profile.startsWith("/tmp/flops-probe-"), `user-data-dir must be /tmp/flops-probe-*, got: ${profile}`);
app.setPath("userData", profile);
app.setPath("sessionData", profile);

const stageLogPath = path.join(profile, process.env.PROBE_PEER_MODE === "1" ? "peer-stages.log" : "auto-init-stages.log");
function logStage(stage, detail = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), stage, ...detail });
  try { fs.appendFileSync(stageLogPath, line + "\n"); } catch {}
  if (process.env.PROBE_PEER_MODE !== "1") console.log(`[STAGE] ${line}`);
}

app.commandLine.appendSwitch("host-resolver-rules", "MAP *.alpha.test 127.0.0.1, MAP *.beta.test 127.0.0.1");
Object.defineProperty(app, "isPackaged", { value: true });
app.on("window-all-closed", () => {});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label = "condition", maxSteps = 200) {
  for (let i = 0; i < maxSteps; i += 1) {
    const val = await fn();
    if (val) return val;
    await wait(50);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

function subscribeTestSse(baseUrl, token, onEvent) {
  const ac = new AbortController();
  let stopped = false;
  (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/test/inbox/stream`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ac.signal,
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText) continue;
            try { onEvent(JSON.parse(jsonText)); } catch {}
          }
        }
      }
    } catch {}
  })();
  return () => { stopped = true; ac.abort(); };
}

async function runPeerClient() {
  const baseUrl = process.env.PROBE_BACKEND_URL;
  const controlFile = process.env.PROBE_PEER_CONTROL;
  const statusFile = process.env.PROBE_PEER_STATUS;
  const initMode = process.env.PROBE_PEER_INIT_MODE || "direct";
  const initToken = process.env.PROBE_PEER_INIT_TOKEN || "";
  const initUser = process.env.PROBE_PEER_INIT_USER || "";
  const initDevice = process.env.PROBE_PEER_INIT_DEVICE || "dev-peer";

  const proxy = require("../main/cobrowserProxy");
  const browser = require("../main/browserView");
  const shell = new BrowserWindow({ show: false, width: 900, height: 700 });
  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, "..") });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL("about:blank");

  const ses = session.fromPartition("persist:flopsbrowser");
  const writeStatus = async (extra = {}) => {
    const st = proxy.publicState();
    const resolvedAlpha = await ses.resolveProxy("http://peer.alpha.test/");
    const payload = {
      ready: true,
      mode: st.mode,
      userId: st.online.userId,
      ownedCount: st.online.owned.length,
      activeStatus: st.online.active.status,
      hasSelection: st.online.active.has_selection,
      activePreferenceId: st.online.active.preference_id,
      resolvedAlpha,
      ...extra,
    };
    fs.writeFileSync(statusFile, JSON.stringify(payload));
    logStage("peer_status", payload);
  };

  let stopSse = () => {};
  const connectAccount = async (token, userId, deviceId) => {
    stopSse();
    await proxy.setAuth({ userId, serverBaseUrl: baseUrl, accessToken: token, deviceId });
    stopSse = subscribeTestSse(baseUrl, token, (ev) => {
      if (ev.type === "cobrowser_proxy_preference_changed") {
        void proxy.syncOnline({ reason: ev.reason }).then(() => writeStatus({ lastEvent: ev }));
      }
    });
    await writeStatus();
  };

  await proxy.setMode(initMode);
  if (initToken) {
    await connectAccount(initToken, initUser, initDevice);
  } else {
    await writeStatus();
  }

  let lastCmdSeq = 0;
  for (let tick = 0; tick < 1200; tick += 1) {
    await wait(50);
    if (!fs.existsSync(controlFile)) continue;
    let cmd = null;
    try { cmd = JSON.parse(fs.readFileSync(controlFile, "utf8")); } catch { continue; }
    if (!cmd || cmd.seq <= lastCmdSeq) continue;
    lastCmdSeq = cmd.seq;
    if (cmd.op === "connect") {
      await connectAccount(cmd.token, cmd.userId, cmd.deviceId);
      await writeStatus({ ack: cmd.seq });
    } else if (cmd.op === "setMode") {
      await proxy.setMode(cmd.mode);
      await writeStatus({ ack: cmd.seq });
    } else if (cmd.op === "exit") {
      await writeStatus({ ack: cmd.seq, exited: true });
      stopSse();
      browser.destroyAll();
      shell.destroy();
      app.exit(0);
      return;
    }
  }
  stopSse();
  browser.destroyAll();
  shell.destroy();
  app.exit(0);
}

async function startIsolatedBackend(sqlitePath, auditPath) {
  const script = path.resolve(__dirname, "probe-cobrowser-proxy-backend.py");
  const child = spawn("python3", [script], {
    env: { ...process.env, PROBE_SQLITE_PATH: sqlitePath, PROBE_AUDIT_PATH: auditPath, PROBE_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`backend timeout: ${stderr}`)), 15000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        try { resolve(JSON.parse(buf.slice(0, idx)).port); } catch (e) { reject(e); }
      }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`backend exited code=${code}: ${stderr}`)); });
  });
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function createSyntheticServer(tag) {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><title>${tag}</title>`);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return { srv, port: srv.address().port };
}

async function runCoordinator() {
  const ownedChildren = [];
  const servers = [];
  let shell = null;
  let browser = null;

  const cleanup = () => {
    try { browser?.destroyAll(); } catch {}
    try { shell?.destroy(); } catch {}
    for (const s of servers) { try { s.close(); } catch {} }
    for (const ch of ownedChildren) {
      try { if (ch && !ch.killed && ch.pid) process.kill(ch.pid, "SIGTERM"); } catch {}
    }
  };

  setTimeout(() => { logStage("timeout_abort"); cleanup(); process.exit(2); }, 90000).unref();

  try {
    const sqlitePath = path.join(profile, "auto-init.sqlite");
    const auditPath = path.join(profile, "device-audit.jsonl");
    const backend = await startIsolatedBackend(sqlitePath, auditPath);
    ownedChildren.push(backend.child);
    const baseUrl = backend.baseUrl;

    const origin = await createSyntheticServer("DIRECT_ORIGIN");
    const proxyA = await createSyntheticServer("SYNTH_PROXY_A");
    const proxyB = await createSyntheticServer("SYNTH_PROXY_B");
    servers.push(origin.srv, proxyA.srv, proxyB.srv);

    const proxy = require("../main/cobrowserProxy");
    browser = require("../main/browserView");
    const command = (name, args = {}) => browser.execCommand(name, args, { origin: "user", conversationId: "auto-init-e2e" });

    shell = new BrowserWindow({ show: false, width: 900, height: 700 });
    browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, "..") });
    browser.registerIpcHandlers(ipcMain);
    await shell.loadURL("about:blank");

    const ses = session.fromPartition("persist:flopsbrowser");
    await command("tab.new", { url: "about:blank" });
    await command("view.setBounds", { x: 0, y: 60, width: 880, height: 600 });
    await command("view.setVisible", { visible: true, owner: "pane" });
    let pageWc;
    await until(() => {
      pageWc = webContents.getAllWebContents().find((w) => w !== shell.webContents);
      return pageWc && !pageWc.isLoading();
    }, "tab ready");
    const fetchTitle = async (host, p) => {
      const url = `http://${host}:${origin.port}${p}?t=${Date.now()}`;
      await pageWc.loadURL(url);
      await until(() => pageWc.getURL() === url && !pageWc.isLoading(), `load ${host}${p}`);
      return pageWc.executeJavaScript("document.title");
    };

    const checks = [];

    // ── Path 1: Auth failure / offline in Auto mode NEVER writes to server ───
    await proxy.setMode("auto");
    await proxy.setAuth({ userId: "acct_empty", serverBaseUrl: baseUrl, accessToken: "invalid-token", deviceId: "dev-bad" });
    assert.equal(proxy.publicState().online.active.status, "none");
    assert.equal(await ses.resolveProxy("http://offline.alpha.test/"), "PROXY 127.0.0.1:1");
    const emptyCheckBefore = await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, { headers: { Authorization: "Bearer tok-empty-1" } })).json();
    assert.equal(emptyCheckBefore.owned.length, 0, "auth failure must NOT create any scheme");
    assert.equal(emptyCheckBefore.active.has_selection, false);
    checks.push("auth_failure_and_offline_never_write");
    logStage("path1_pass");

    // ── Path 2: Concurrent two-client startup on virgin empty account in Auto ─
    // Both Client 1 (already in Auto) and Peer (already in Auto) connect to acct_empty simultaneously!
    const peerProfile = `/tmp/flops-probe-autoinit-peer-${crypto.randomUUID().slice(0, 8)}`;
    fs.mkdirSync(peerProfile, { recursive: true });
    const peerControl = path.join(peerProfile, "control.json");
    const peerStatus = path.join(peerProfile, "status.json");
    const peerChild = spawn(process.execPath, [__filename, `--user-data-dir=${peerProfile}`], {
      env: {
        ...process.env,
        PROBE_PEER_MODE: "1",
        PROBE_BACKEND_URL: baseUrl,
        PROBE_PEER_CONTROL: peerControl,
        PROBE_PEER_STATUS: peerStatus,
        PROBE_PEER_INIT_MODE: "auto",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let peerStderr = "";
    peerChild.stderr.on("data", (d) => { peerStderr += d.toString(); });
    ownedChildren.push(peerChild);

    const readPeer = () => {
      if (!fs.existsSync(peerStatus)) return null;
      try { return JSON.parse(fs.readFileSync(peerStatus, "utf8")); } catch { return null; }
    };
    const sendPeer = async (seq, payload) => {
      fs.writeFileSync(peerControl, JSON.stringify({ seq, ...payload }));
      await until(() => readPeer()?.ack === seq, `peer ack ${seq} (${peerStderr})`);
      return readPeer();
    };
    await until(() => readPeer()?.ready && readPeer()?.mode === "auto", `peer ready (${peerStderr})`, 300);

    // Fire BOTH clients simultaneously!
    const peerConnPromise = sendPeer(1, { op: "connect", token: "tok-empty-2", userId: "acct_empty", deviceId: "dev-empty-2" });
    const c1ConnPromise = proxy.setAuth({ userId: "acct_empty", serverBaseUrl: baseUrl, accessToken: "tok-empty-1", deviceId: "dev-empty-1" });
    const [peerAfterEmpty] = await Promise.all([peerConnPromise, c1ConnPromise]);

    const c1AfterEmpty = proxy.publicState();
    assert.equal(c1AfterEmpty.online.owned.length, 1, "concurrent startup must create EXACTLY 1 empty scheme");
    assert.equal(peerAfterEmpty.ownedCount, 1, "peer must also see EXACTLY 1 empty scheme");
    assert.equal(c1AfterEmpty.online.active.status, "active");
    assert.equal(peerAfterEmpty.activeStatus, "active");
    assert.equal(c1AfterEmpty.online.active.preference_id, peerAfterEmpty.activePreferenceId, "both clients share exact same user-level active scheme");
    const emptyPref = c1AfterEmpty.online.active.preference;
    assert.deepEqual(emptyPref.sources, []);
    assert.deepEqual(emptyPref.rules, []);
    assert.equal(emptyPref.default_route, "direct");
    assert.equal(await fetchTitle("empty.alpha.test", "/direct"), "DIRECT_ORIGIN");
    assert.equal(peerAfterEmpty.resolvedAlpha, "DIRECT");

    // Manual new scheme template preserved unchanged!
    const manualTpl = (await proxy.createPreference({ name: "手动模板保留" })).preference;
    assert.equal(manualTpl.sources.length, 1);
    assert.equal(manualTpl.sources[0].name, "proxy");
    assert.equal(manualTpl.sources[0].address, "http://127.0.0.1:7890");
    assert.equal(manualTpl.default_route, manualTpl.sources[0].id);

    // Explicit deactivation is NOT treated as first time even on re-entering Auto!
    await proxy.deactivatePreference();
    assert.equal(proxy.publicState().online.active.status, "none");
    assert.equal(proxy.publicState().online.active.has_selection, true);
    await proxy.setMode("direct");
    await proxy.setMode("auto");
    assert.equal(proxy.publicState().online.active.status, "none", "explicit deactivation must NOT auto-reactivate");
    assert.equal(await ses.resolveProxy("http://after-deact.alpha.test/"), "PROXY 127.0.0.1:1");
    checks.push("concurrent_empty_auto_init_template_preserved_and_deactivate_not_first_time");
    logStage("path2_pass", { emptySchemeId: emptyPref.id });

    // ── Path 3: Existing owned schemes + switching to Auto picks first owned & syncs to Peer (mode independent!) ─
    // Pre-create 2 owned schemes on acct_owned via API (never activated!)
    const sOlder = (await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-owned-1" },
      body: JSON.stringify({
        name: "旧方案B",
        sources: [{ id: "src_b", name: "proxy-b", address: `http://127.0.0.1:${proxyB.port}` }],
        default_route: "src_b",
        rules: [],
      }),
    })).json()).preference;
    await wait(30);
    const sFirst = (await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-owned-1" },
      body: JSON.stringify({
        name: "第一套自有方案A",
        sources: [{ id: "src_a", name: "proxy-a", address: `http://127.0.0.1:${proxyA.port}` }],
        default_route: "src_a",
        rules: [],
      }),
    })).json()).preference;

    // Both Client 1 and Peer start in DIRECT mode on acct_owned -> NO auto-init while in Direct!
    await proxy.setMode("direct");
    await proxy.setAuth({ userId: "acct_owned", serverBaseUrl: baseUrl, accessToken: "tok-owned-1", deviceId: "dev-owned-1" });
    await sendPeer(2, { op: "setMode", mode: "direct" });
    await sendPeer(3, { op: "connect", token: "tok-owned-2", userId: "acct_owned", deviceId: "dev-owned-2" });
    assert.equal(proxy.publicState().online.active.status, "none", "staying in direct must NOT auto-activate");
    assert.equal(readPeer().activeStatus, "none");

    // Client 1 switches to Auto -> automatically activates sFirst (list[0]) without clicking Activate!
    await proxy.setMode("auto");
    assert.equal(proxy.publicState().online.active.status, "active");
    assert.equal(proxy.publicState().online.active.preference_id, sFirst.id, "must pick first owned scheme in list");
    assert.equal(proxy.publicState().online.owned.length, 2, "must NOT create an extra empty scheme");
    assert.equal(await fetchTitle("auto1.alpha.test", "/a"), "SYNTH_PROXY_A");

    // Peer immediately receives SSE and syncs sFirst while keeping Peer mode === "direct"!
    await until(() => readPeer()?.activePreferenceId === sFirst.id, "peer synced auto-activated first scheme via SSE");
    assert.equal(readPeer().mode, "direct", "peer runtime mode MUST NOT link to Client 1 auto");

    // Client 1 manually switches active scheme to sOlder -> Peer immediately syncs sOlder (still direct), then uses sOlder when Peer switches to auto!
    await proxy.activatePreference({ preferenceId: sOlder.id });
    assert.equal(await fetchTitle("auto2.alpha.test", "/b"), "SYNTH_PROXY_B");
    await until(() => readPeer()?.activePreferenceId === sOlder.id, "peer synced manual switch via SSE");
    assert.equal(readPeer().mode, "direct", "peer runtime mode still independent");
    const peerNowAuto = await sendPeer(4, { op: "setMode", mode: "auto" });
    assert.equal(peerNowAuto.resolvedAlpha, `PROXY 127.0.0.1:${proxyB.port}`, "peer uses synced user-level scheme immediately");

    // Deleting own active scheme is NOT treated as first time!
    await proxy.deletePreference(sOlder.id);
    assert.equal(proxy.publicState().online.active.status, "none");
    assert.equal(proxy.publicState().online.active.has_selection, true);
    await proxy.setMode("direct");
    await proxy.setMode("auto");
    assert.equal(proxy.publicState().online.active.status, "none", "deleting own active scheme must NOT trigger first-time auto-select");
    assert.equal(await ses.resolveProxy("http://after-del.alpha.test/"), "PROXY 127.0.0.1:1");

    await sendPeer(5, { op: "exit" });
    checks.push("first_owned_auto_select_cross_client_sync_independent_mode_and_delete_guard");
    logStage("path3_pass_all", { sFirst: sFirst.id, sOlder: sOlder.id, checksCount: checks.length });

    console.log(JSON.stringify({ pass: true, profile, stageLogPath, checks }, null, 2));
    cleanup();
    app.exit(0);
  } catch (err) {
    logStage("e2e_error", { error: err && err.stack ? err.stack : String(err) });
    console.error("E2E FAILURE:", err && err.stack ? err.stack : err);
    cleanup();
    app.exit(1);
  }
}

app.whenReady().then(() => (process.env.PROBE_PEER_MODE === "1" ? runPeerClient() : runCoordinator()));

#!/usr/bin/env node
"use strict";

/**
 * Hidden Electron end-to-end verification for unified account-scheme cobrowser proxy.
 *
 * Isolation guarantees:
 *   - Disposable userData/sessionData under /tmp/flops-probe-*
 *   - Disposable SQLite DB under /tmp/flops-probe-* (via probe-cobrowser-proxy-backend.py)
 *   - Isolated test accounts (acct_owner, acct_b, acct_c)
 *   - Hidden BrowserWindow (show: false; never pops up or steals focus)
 *   - Synthetic local origin + synthetic Proxy A/B/C/407 + unreachable dead port
 *   - Stage-by-stage logging to <profile>/e2e-stages.log and stdout
 *   - Tracks and stops ONLY child PIDs created by this script; never touches active desktop or port forwarding.
 */

const { app, BrowserWindow, ipcMain, webContents, session } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const profile = app.commandLine.getSwitchValue("user-data-dir");
assert.ok(profile && profile.startsWith("/tmp/flops-probe-"), `user-data-dir must be /tmp/flops-probe-*, got: ${profile}`);
app.setPath("userData", profile);
app.setPath("sessionData", profile);

const stageLogPath = path.join(profile, process.env.PROBE_PEER_MODE === "1" ? "peer-stages.log" : "e2e-stages.log");
function logStage(stage, detail = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), stage, ...detail });
  try { fs.appendFileSync(stageLogPath, line + "\n"); } catch {}
  if (process.env.PROBE_PEER_MODE !== "1") console.log(`[STAGE] ${line}`);
}

let appRoot = path.resolve(__dirname, "..");
if (process.env.PROBE_DIST) {
  appRoot = path.join(profile, "app");
  fs.mkdirSync(appRoot, { recursive: true });
  const linkIfMissing = (src, dst) => { if (!fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir"); };
  linkIfMissing(path.resolve(__dirname, "../bridge"), path.join(appRoot, "bridge"));
  linkIfMissing(path.resolve(process.env.PROBE_DIST), path.join(appRoot, "dist"));
}

app.commandLine.appendSwitch(
  "host-resolver-rules",
  "MAP *.alpha.test 127.0.0.1, MAP *.beta.test 127.0.0.1, MAP *.direct.test 127.0.0.1, MAP *.other.test 127.0.0.1, MAP *.badproxy.test 127.0.0.1",
);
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

// ── Peer mode: second isolated hidden Electron process ───────────────────────
async function runPeerClient() {
  const baseUrl = process.env.PROBE_BACKEND_URL;
  const controlFile = process.env.PROBE_PEER_CONTROL;
  const statusFile = process.env.PROBE_PEER_STATUS;
  assert.ok(baseUrl && controlFile && statusFile, "missing peer env vars");
  logStage("peer_boot", { baseUrl });

  const proxy = require("../main/cobrowserProxy");
  const browser = require("../main/browserView");
  const shell = new BrowserWindow({ show: false, width: 900, height: 700 });
  browser.configure({ getMainWindow: () => shell, appRoot });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL("about:blank");

  const writeStatus = (extra = {}) => {
    const st = proxy.publicState();
    const payload = {
      ready: true,
      mode: st.mode,
      manualSourceId: st.manualSourceId,
      userId: st.online.userId,
      connected: st.online.connected,
      ownedIds: st.online.owned.map((p) => p.id),
      activeStatus: st.online.active.status,
      activePreferenceId: st.online.active.preference_id,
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
    writeStatus();
  };

  await proxy.setMode("direct");
  await connectAccount("tok-owner-2", "acct_owner", "dev-peer-2");

  let lastCmdSeq = 0;
  for (let tick = 0; tick < 1200; tick += 1) {
    await wait(50);
    if (!fs.existsSync(controlFile)) continue;
    let cmd = null;
    try { cmd = JSON.parse(fs.readFileSync(controlFile, "utf8")); } catch { continue; }
    if (!cmd || cmd.seq <= lastCmdSeq) continue;
    lastCmdSeq = cmd.seq;
    if (cmd.op === "setMode") {
      await proxy.setMode(cmd.mode);
      writeStatus({ ack: cmd.seq });
    } else if (cmd.op === "switchAccount") {
      await connectAccount(cmd.token, cmd.userId, cmd.deviceId);
      writeStatus({ ack: cmd.seq });
    } else if (cmd.op === "exit") {
      writeStatus({ ack: cmd.seq, exited: true });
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

// ── Coordinator helpers ──────────────────────────────────────────────────────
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
    const timer = setTimeout(() => reject(new Error(`backend startup timeout: ${stderr}`)), 15000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        try { resolve(JSON.parse(buf.slice(0, idx)).port); } catch (e) { reject(e); }
      }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`backend exited early code=${code}: ${stderr}`)); });
  });
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function createSyntheticServer(tag, { require407 = false } = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push({
      tag,
      method: req.method,
      host: req.headers.host || "",
      url: req.url,
      proxyAuth: req.headers["proxy-authorization"] || "",
      auth: req.headers.authorization || "",
    });
    if (require407 && !req.headers["proxy-authorization"]) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="SyntheticProxy"' });
      res.end("Proxy Authentication Required");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><title>${tag}</title><div id="route">${tag}:${req.headers.host || ""}</div>`);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return { srv, port: srv.address().port, hits };
}

async function getUnusedClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function runCoordinator() {
  const ownedChildren = [];
  const servers = [];
  let stopSse = () => {};
  let shell = null;
  let browser = null;

  const cleanup = () => {
    stopSse();
    try { browser?.destroyAll(); } catch {}
    try { shell?.destroy(); } catch {}
    for (const s of servers) { try { s.close(); } catch {} }
    for (const ch of ownedChildren) {
      try { if (ch && !ch.killed && ch.pid) process.kill(ch.pid, "SIGTERM"); } catch {}
    }
  };

  setTimeout(() => { logStage("timeout_abort"); cleanup(); process.exit(2); }, 110000).unref();

  try {
    const sqlitePath = path.join(profile, "cobrowser-proxy-test.sqlite");
    const auditPath = path.join(profile, "device-audit.jsonl");
    const backend = await startIsolatedBackend(sqlitePath, auditPath);
    ownedChildren.push(backend.child);
    const baseUrl = backend.baseUrl;
    logStage("backend_ready", { baseUrl, sqlitePath });

    const origin = await createSyntheticServer("DIRECT_ORIGIN");
    const proxyA = await createSyntheticServer("SYNTH_PROXY_A");
    const proxyB = await createSyntheticServer("SYNTH_PROXY_B");
    const proxyC = await createSyntheticServer("SYNTH_PROXY_C");
    const proxy407 = await createSyntheticServer("SYNTH_PROXY_407", { require407: true });
    servers.push(origin.srv, proxyA.srv, proxyB.srv, proxyC.srv, proxy407.srv);
    const deadPort = await getUnusedClosedPort();
    logStage("synthetic_servers_ready", { origin: origin.port, proxyA: proxyA.port, proxyB: proxyB.port, proxyC: proxyC.port, proxy407: proxy407.port, deadPort });

    // Pre-seed settings.json with LEGACY local rules/server/auth BEFORE configure() to prove:
    // 1. Legacy file is NOT deleted on boot;
    // 2. Legacy local rules/server/auth NEVER take effect in auto or proxy mode;
    // 3. Legacy credentials are NEVER migrated/uploaded.
    const settingsPath = path.join(profile, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        cobrowserProxy: {
          mode: "auto",
          server: { host: "127.0.0.1", port: proxyA.port, protocol: "http", auth: { username: "legacyuser", password: "legacy-secret-password" } },
          rules: [{ type: "host", pattern: "*.alpha.test", action: "proxy" }],
          fallback: "direct",
        },
      }, null, 2),
    );

    const proxy = require("../main/cobrowserProxy");
    assert.equal(typeof proxy.importLocalToNewPreference, "undefined", "legacy import helper must be removed");
    browser = require("../main/browserView");
    const command = (name, args = {}) =>
      browser.execCommand(name, args, { origin: "user", conversationId: "proxy-pref-e2e" });

    shell = new BrowserWindow({
      show: false,
      width: 1100,
      height: 800,
      webPreferences: { sandbox: true, preload: path.resolve(__dirname, "../bridge/preload.js") },
    });
    ipcMain.on("localSettings:hydrate", (ev) => { ev.returnValue = {}; });
    ipcMain.on("native-scroll:available", (ev) => { ev.returnValue = false; });
    ipcMain.on("scroll-perf:available", (ev) => { ev.returnValue = false; });
    ipcMain.handle("app:getVersion", () => "probe");
    for (const [name, value] of [
      ["getCobrowserZoom", 1],
      ["getCobrowserWebApiGrants", []],
      ["getCobrowserTrustedInsecureOrigins", []],
      ["getCobrowserDevtoolsEnhanced", false],
    ]) {
      ipcMain.handle(`core:settings:${name}`, () => value);
    }
    browser.configure({ getMainWindow: () => shell, appRoot });
    browser.registerIpcHandlers(ipcMain);
    await shell.loadURL("about:blank");

    const ses = session.fromPartition("persist:flopsbrowser");
    const evidence = { stageLogPath, checks: [] };

    await command("tab.new", { url: "about:blank" });
    await command("view.setBounds", { x: 0, y: 60, width: 1080, height: 700 });
    await command("view.setVisible", { visible: true, owner: "pane" });
    let pageWc;
    await until(() => {
      pageWc = webContents.getAllWebContents().find((w) => w !== shell.webContents && !w.getURL().includes("cobrowser-chrome"));
      return pageWc && !pageWc.isLoading();
    }, "initial tab webContents ready");
    await wait(150);

    const fetchRouteViaTab = async (host, p = "/check") => {
      const targetUrl = `http://${host}:${origin.port}${p}?t=${Date.now()}`;
      await pageWc.loadURL(targetUrl);
      await until(() => pageWc.getURL() === targetUrl && !pageWc.isLoading(), `load ${host}${p}`);
      return pageWc.executeJavaScript("document.title");
    };

    // ── Stage 1: Legacy rules ignored, unactivated/offline fail-closed, direct unaffected, UI has NO local/online split ─
    assert.equal(fs.existsSync(settingsPath), true, "legacy settings.json must NOT be deleted");
    assert.equal(proxy.publicState().mode, "auto");
    assert.equal("rules" in proxy.publicState(), false, "no legacy local rules in publicState");
    assert.equal("server" in proxy.publicState(), false, "no legacy local server in publicState");
    // Before login (offline) in auto mode: legacy *.alpha.test -> proxyA MUST NOT apply, MUST NOT silently go DIRECT!
    await until(async () => (await ses.resolveProxy("http://old.alpha.test/")) === "PROXY 127.0.0.1:1", "offline auto fail-closed");
    proxyA.hits.length = 0; origin.hits.length = 0;
    let offlineFailed = false;
    try { await pageWc.loadURL(`http://old.alpha.test:${origin.port}/legacy-check`); } catch { offlineFailed = true; }
    assert.equal(offlineFailed, true, "offline auto mode must fail-closed, ignoring legacy local rules");
    assert.equal(proxyA.hits.length, 0, "legacy proxyA must NOT be hit");
    assert.equal(origin.hits.length, 0, "must NOT silently go DIRECT");

    // Sign in acct_owner with 0 schemes: must NOT auto-create/activate a scheme, must NOT upload legacy creds/rules
    await proxy.setAuth({ userId: "acct_owner", serverBaseUrl: baseUrl, accessToken: "tok-owner-1", deviceId: "dev-owner-1" });
    assert.equal(proxy.publicState().online.owned.length, 0, "must NOT auto-create or upload legacy rules");
    assert.equal(proxy.publicState().online.active.status, "none", "must NOT auto-activate a scheme");
    assert.equal(await ses.resolveProxy("http://unactivated.alpha.test/"), "PROXY 127.0.0.1:1", "unactivated auto stays fail-closed");
    const dbInitial = fs.readFileSync(sqlitePath, "latin1");
    assert.equal(dbInitial.includes("legacy-secret-password"), false);
    assert.equal(dbInitial.includes("legacyuser"), false);

    // Open proxy dropdown & settings modal while unactivated (no scheme) -> must work & have NO local/import UI!
    await command("chrome.toggle", { mode: "proxy", anchorX: 900 });
    let chromeWc;
    await until(() => {
      chromeWc = webContents.getAllWebContents().find((w) => w.getURL().includes("cobrowser-chrome"));
      return chromeWc && !chromeWc.isLoading();
    }, "chrome view load while unactivated");
    const chromeJs = (code) => chromeWc.executeJavaScript(code);
    await until(() => chromeJs("document.body.innerText.includes('尚未激活代理方案') && document.body.innerText.includes('打开设置选择方案')"), "unactivated banner in proxy dropdown");
    await chromeJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('打开设置选择方案')); b.click(); })()`);
    await until(() => chromeJs("document.body.innerText.includes('代理方案') && document.body.innerText.includes('运行模式')"), "settings modal opens from unactivated state");
    const settingsText = await chromeJs("document.body.innerText");
    assert.equal(settingsText.includes("本机旧 Auto 规则"), false, "UI must NOT show legacy local rules");
    assert.equal(settingsText.includes("本机手动代理服务器"), false, "UI must NOT show legacy manual server");
    assert.equal(settingsText.includes("导入本机旧配置"), false, "UI must NOT show legacy import");
    assert.equal(settingsText.includes("在线 Auto 方案"), false, "UI must NOT split into local vs online");
    await chromeJs("window.cobrowserChrome.dismiss()");

    // Direct mode works immediately even with NO active scheme!
    await proxy.setMode("direct");
    assert.equal(await fetchRouteViaTab("d0.direct.test", "/direct-ok"), "DIRECT_ORIGIN");
    // Web page isolation check
    const webLeak = await pageWc.executeJavaScript(`(() => ({
      hasCobrowserProxy: typeof window.cobrowserProxy !== 'undefined',
      hasFlopsCore: typeof window.flopsCore !== 'undefined',
      hasCobrowserChrome: typeof window.cobrowserChrome !== 'undefined',
    }))()`);
    assert.deepEqual(webLeak, { hasCobrowserProxy: false, hasFlopsCore: false, hasCobrowserChrome: false });
    evidence.checks.push("legacy_rules_ignored_no_local_ui_unactivated_opens_settings_and_direct_works");
    logStage("stage1_pass", { webLeak });

    // ── Stage 2: Scheme template, 2-source Auto split, rename, and Manual Proxy source picker ─
    // Reject credentials in online scheme
    assert.equal((await proxy.createPreference({ name: "bad", sources: [{ name: "x", address: `http://u:p@127.0.0.1:${proxyA.port}` }], default_route: "direct", rules: [] })).status, 422);

    const tpl = (await proxy.createPreference({ name: "主分流方案" })).preference;
    assert.equal(tpl.sources.length, 1);
    assert.equal(tpl.sources[0].name, "proxy");
    assert.equal(tpl.sources[0].address, "http://127.0.0.1:7890");
    assert.equal(tpl.default_route, tpl.sources[0].id);

    const srcAId = tpl.sources[0].id;
    const srcBId = "src_second_line";
    await proxy.updatePreference(tpl.id, {
      name: "主分流方案",
      sources: [
        { id: srcAId, name: "甲线路", address: `http://127.0.0.1:${proxyA.port}` },
        { id: srcBId, name: "乙线路", address: `http://127.0.0.1:${proxyB.port}` },
      ],
      default_route: srcAId,
      rules: [
        { type: "host", pattern: "*.alpha.test", target: srcAId },
        { type: "host", pattern: "*.beta.test", target: srcBId },
        { type: "host", pattern: "*.direct.test", target: "direct" },
      ],
    });
    const actOwner = await proxy.activatePreference({ preferenceId: tpl.id });
    assert.equal(actOwner.ok, true);
    assert.equal(proxy.publicState().mode, "direct", "activating scheme must NOT switch mode");
    const revBeforeManual = proxy.publicState().online.active.preference.revision;

    // Auto mode real traffic splitting
    await proxy.setMode("auto");
    assert.equal(await fetchRouteViaTab("a1.alpha.test", "/s1"), "SYNTH_PROXY_A");
    assert.equal(await fetchRouteViaTab("b1.beta.test", "/s2"), "SYNTH_PROXY_B");
    assert.equal(await fetchRouteViaTab("d1.direct.test", "/s3"), "DIRECT_ORIGIN");
    assert.equal(await fetchRouteViaTab("f1.other.test", "/s4"), "SYNTH_PROXY_A");

    // Manual Proxy mode: select from active scheme's named sources (runtime choice ONLY, NOT written to scheme!)
    await proxy.setMode("proxy");
    // Default picks default_route (srcAId -> proxyA)
    assert.equal(proxy.publicState().manualSource.id, srcAId);
    assert.equal(await fetchRouteViaTab("m1.beta.test", "/m1"), "SYNTH_PROXY_A", "manual proxy on srcA overrides beta rule");
    assert.equal(await fetchRouteViaTab("m2.direct.test", "/m2"), "SYNTH_PROXY_A", "manual proxy on srcA overrides direct rule");

    // Verify dropdown shows manual source selector when in proxy mode
    await command("chrome.toggle", { mode: "proxy", anchorX: 900 });
    await until(() => chromeJs("!!document.querySelector('[aria-label=\"手动代理来源\"]')"), "manual source selector in proxy dropdown");
    // Switch manual source to srcBId via chrome dropdown IPC!
    await chromeJs(`window.cobrowserChrome.setManualProxySource(${JSON.stringify(srcBId)})`);
    await until(() => proxy.publicState().manualSourceId === srcBId, "manual source switched to srcB");
    await chromeJs("window.cobrowserChrome.dismiss()");

    assert.equal(await fetchRouteViaTab("m3.alpha.test", "/m3"), "SYNTH_PROXY_B", "manual proxy on srcB routes all traffic to Proxy B");
    assert.equal(proxy.publicState().online.active.preference.revision, revBeforeManual, "choosing manual proxy source MUST NOT write to online scheme");

    // Direct mode still works cleanly
    await proxy.setMode("direct");
    assert.equal(await fetchRouteViaTab("m4.alpha.test", "/m4"), "DIRECT_ORIGIN");

    // Rename sources keeping stable IDs -> Auto & Manual keep working!
    await proxy.updatePreference(tpl.id, {
      name: "主分流方案",
      sources: [
        { id: srcAId, name: "甲线路-新名", address: `http://127.0.0.1:${proxyA.port}` },
        { id: srcBId, name: "乙线路-新名", address: `http://127.0.0.1:${proxyB.port}` },
      ],
      default_route: srcAId,
      rules: [
        { type: "host", pattern: "*.alpha.test", target: srcAId },
        { type: "host", pattern: "*.beta.test", target: srcBId },
        { type: "host", pattern: "*.direct.test", target: "direct" },
      ],
    });
    await proxy.setMode("auto");
    assert.equal(await fetchRouteViaTab("a2.alpha.test", "/r1"), "SYNTH_PROXY_A");
    assert.equal(await fetchRouteViaTab("b2.beta.test", "/r2"), "SYNTH_PROXY_B");

    // 407 proxy never receives legacy credentials
    const scheme407 = (await proxy.createPreference({
      name: "测407",
      sources: [{ id: "src_407", name: "p407", address: `http://127.0.0.1:${proxy407.port}` }],
      default_route: "src_407",
      rules: [],
    })).preference;
    await proxy.activatePreference({ preferenceId: scheme407.id });
    proxy407.hits.length = 0;
    try { await pageWc.loadURL(`http://authcheck.alpha.test:${origin.port}/407`); } catch {}
    await wait(150);
    assert.ok(proxy407.hits.length >= 1);
    assert.equal(proxy407.hits.every((h) => h.proxyAuth === ""), true);
    await proxy.activatePreference({ preferenceId: tpl.id });

    evidence.checks.push("template_auto_split_manual_source_picker_rename_and_no_cred_leak");
    logStage("stage2_pass", { manualSourceAfterSwitch: srcBId, schemeRevUnchangedByManual: revBeforeManual });

    // ── Stage 3: Two hidden Electron windows: activation syncs, mode & manual source independent, cache isolated ─
    const peerProfile = `/tmp/flops-probe-peer-${crypto.randomUUID().slice(0, 8)}`;
    fs.mkdirSync(peerProfile, { recursive: true });
    const peerControl = path.join(peerProfile, "control.json");
    const peerStatus = path.join(peerProfile, "status.json");
    const peerChild = spawn(process.execPath, [__filename, `--user-data-dir=${peerProfile}`], {
      env: { ...process.env, PROBE_PEER_MODE: "1", PROBE_BACKEND_URL: baseUrl, PROBE_PEER_CONTROL: peerControl, PROBE_PEER_STATUS: peerStatus },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let peerStderr = "";
    peerChild.stderr.on("data", (d) => { peerStderr += d.toString(); });
    ownedChildren.push(peerChild);

    const readPeerStatus = () => {
      if (!fs.existsSync(peerStatus)) return null;
      try { return JSON.parse(fs.readFileSync(peerStatus, "utf8")); } catch { return null; }
    };
    const sendPeerCmd = async (seq, payload) => {
      fs.writeFileSync(peerControl, JSON.stringify({ seq, ...payload }));
      await until(() => readPeerStatus()?.ack === seq, `peer ack ${seq} (${peerStderr})`);
      return readPeerStatus();
    };

    await until(() => readPeerStatus()?.ready && readPeerStatus()?.activePreferenceId === tpl.id, `peer initial sync (${peerStderr})`, 300);
    assert.equal(readPeerStatus().mode, "direct");

    const scheme2 = (await proxy.createPreference({ name: "方案二-双端同步" })).preference;
    await proxy.activatePreference({ preferenceId: scheme2.id });
    await until(() => readPeerStatus()?.activePreferenceId === scheme2.id, "peer SSE activation sync");
    assert.equal(readPeerStatus().mode, "direct", "peer mode stays direct");

    await sendPeerCmd(1, { op: "setMode", mode: "proxy" });
    await wait(150);
    assert.equal(readPeerStatus().mode, "proxy");
    assert.equal(proxy.publicState().mode, "auto", "Client 1 mode stays auto");

    const peerSwitched = await sendPeerCmd(2, { op: "switchAccount", token: "tok-user-b", userId: "acct_b", deviceId: "dev-b" });
    assert.deepEqual(peerSwitched.ownedIds, []);
    assert.equal(peerSwitched.activeStatus, "none");
    await sendPeerCmd(3, { op: "exit" });

    await proxy.activatePreference({ preferenceId: tpl.id });
    evidence.checks.push("two_window_activation_sync_independent_mode_and_account_cache_isolation");
    logStage("stage3_pass");

    // ── Stage 4: Dual-account sharing, recipient address-change consent, independent multi-token revocation & cache boundary ─
    const t1 = await proxy.createToken(tpl.id, "给用户B");
    const t2 = await proxy.createToken(tpl.id, "给用户C");
    assert.equal(t1.ok, true); assert.equal(t2.ok, true);

    stopSse();
    await proxy.setAuth({ userId: "acct_b", serverBaseUrl: baseUrl, accessToken: "tok-user-b", deviceId: "dev-user-b" });
    stopSse = subscribeTestSse(baseUrl, "tok-user-b", (ev) => {
      if (ev.type === "cobrowser_proxy_preference_changed") void proxy.syncOnline({ reason: ev.reason });
    });

    const prevB = await proxy.previewShare({ preferenceId: tpl.id, shareToken: t1.share_token });
    assert.equal(prevB.ok, true);
    await proxy.setMode("proxy");
    const actB = await proxy.activatePreference({ preferenceId: tpl.id, shareToken: t1.share_token, approvedAddresses: prevB.approved_addresses });
    assert.equal(actB.ok, true);
    assert.equal(proxy.publicState().mode, "proxy");
    await proxy.setMode("auto");
    assert.equal(await fetchRouteViaTab("b-a.alpha.test", "/t1a"), "SYNTH_PROXY_A");

    // Owner changes actual proxy address -> User B blocked with approval_required, never hits proxyC or DIRECT
    await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-owner-1" },
      body: JSON.stringify({
        name: "主分流方案",
        sources: [
          { id: srcAId, name: "甲线路-换地址", address: `http://127.0.0.1:${proxyC.port}` },
          { id: srcBId, name: "乙线路-新名", address: `http://127.0.0.1:${proxyB.port}` },
        ],
        default_route: srcAId,
        rules: [
          { type: "host", pattern: "*.alpha.test", target: srcAId },
          { type: "host", pattern: "*.beta.test", target: srcBId },
        ],
      }),
    });
    await until(() => proxy.publicState().online.active.status === "approval_required", "User B approval_required");
    assert.equal(await ses.resolveProxy("http://unapproved.alpha.test/"), "PROXY 127.0.0.1:1");
    proxyC.hits.length = 0; origin.hits.length = 0;
    try { await pageWc.loadURL(`http://unapproved.alpha.test:${origin.port}/no`); } catch {}
    assert.equal(proxyC.hits.length, 0); assert.equal(origin.hits.length, 0);

    // Explicit approval restores routing
    const approvedB = await proxy.approveActiveAddresses({ approvedAddresses: [`http://127.0.0.1:${proxyC.port}`, `http://127.0.0.1:${proxyB.port}`] });
    assert.equal(approvedB.ok, true);
    assert.equal(await fetchRouteViaTab("approved.alpha.test", "/okc"), "SYNTH_PROXY_C");

    // User C activates with T2
    const actC = await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/active`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-user-c" },
      body: JSON.stringify({ preference_id: tpl.id, share_token: t2.share_token, approved_addresses: [`http://127.0.0.1:${proxyC.port}`, `http://127.0.0.1:${proxyB.port}`] }),
    });
    assert.equal(actC.status, 200);

    // Revoke ONLY T1 -> User B immediately revoked + internal cache purged of preference payload, User C stays active
    await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}/tokens/${t1.token.id}/revoke`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-owner-1" },
    });
    await until(() => proxy.publicState().online.active.status === "revoked", "User B revoked via SSE");
    assert.equal(proxy.publicState().mode, "auto");
    assert.equal(await ses.resolveProxy("http://revoked.alpha.test/"), "PROXY 127.0.0.1:1");
    // Verify per-account internal cache on disk respects revocation & stores NO raw tokens
    const cacheFiles = fs.readdirSync(profile).filter((f) => f.startsWith("cobrowser-proxy-cache-"));
    assert.ok(cacheFiles.length >= 2, "separate per-account internal cache files exist");
    for (const cf of cacheFiles) {
      const text = fs.readFileSync(path.join(profile, cf), "utf8");
      assert.equal(text.includes(t1.share_token), false);
      assert.equal(text.includes(t2.share_token), false);
      assert.equal(text.includes("legacy-secret-password"), false);
      const parsed = JSON.parse(text);
      if (parsed.userId === "acct_b") {
        assert.equal(parsed.active.status, "revoked");
        assert.equal(parsed.active.preference, null, "revoked cache MUST NOT retain scheme payload");
      }
    }
    const stateC1 = await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, { headers: { Authorization: "Bearer tok-user-c" } })).json();
    assert.equal(stateC1.active.status, "active");
    await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}/tokens/${t2.token.id}/revoke`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-owner-1" },
    });
    const stateC2 = await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, { headers: { Authorization: "Bearer tok-user-c" } })).json();
    assert.equal(stateC2.active.status, "revoked");

    evidence.checks.push("sharing_address_consent_independent_revocation_and_cache_boundary");
    logStage("stage4_pass", { cacheFileCount: cacheFiles.length });

    // ── Stage 5: Bad proxy (scheme pointing to closed deadPort) & revoked state still open proxy menu + settings ─
    await proxy.setAuth({ userId: "acct_owner", serverBaseUrl: baseUrl, accessToken: "tok-owner-1", deviceId: "dev-owner-1" });
    const badScheme = (await proxy.createPreference({
      name: "坏代理方案",
      sources: [{ id: "src_dead", name: "坏节点", address: `http://127.0.0.1:${deadPort}` }],
      default_route: "src_dead",
      rules: [],
    })).preference;
    await proxy.activatePreference({ preferenceId: badScheme.id });
    await proxy.setMode("proxy");
    let badFailed = false;
    try { await pageWc.loadURL(`http://broken.badproxy.test:${origin.port}/dead`); } catch { badFailed = true; }
    assert.equal(badFailed, true);

    const toggleRes = await command("chrome.toggle", { mode: "proxy", anchorX: 900 });
    assert.equal(toggleRes.visible, true, "proxy menu opens after bad proxy failure");
    await until(() => chromeJs("document.body.innerText.includes('坏节点') && document.body.innerText.includes('设置…')"), "proxy dropdown shows bad source and settings");
    await chromeJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '设置…'); b.click(); })()`);
    await until(() => chromeJs("document.body.innerText.includes('代理方案') && document.body.innerText.includes('手动代理来源')"), "settings modal opens after bad proxy failure");

    // Switching to Direct recovers immediately
    await proxy.setMode("direct");
    assert.equal(await fetchRouteViaTab("recovered.direct.test", "/ok"), "DIRECT_ORIGIN");
    evidence.checks.push("bad_proxy_still_opens_menu_and_settings_and_direct_recovers");
    logStage("stage5_pass_all", { checksCount: evidence.checks.length });

    console.log(JSON.stringify({ pass: true, profile, evidence }, null, 2));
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

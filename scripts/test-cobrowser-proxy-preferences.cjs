#!/usr/bin/env node
"use strict";

/**
 * Hidden Electron end-to-end verification for cobrowser online Auto proxy preferences.
 *
 * Isolation guarantees:
 *   - Disposable userData/sessionData under /tmp/flops-probe-*
 *   - Disposable SQLite DB under /tmp/flops-probe-* (via probe-cobrowser-proxy-backend.py)
 *   - Isolated test accounts (acct_owner, acct_b, acct_c)
 *   - Hidden BrowserWindow (show: false; never pops up or steals focus)
 *   - Synthetic local origin + synthetic Proxy A + synthetic Proxy B + synthetic Proxy C (407/addr-change) + dead port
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
  try {
    fs.appendFileSync(stageLogPath, line + "\n");
  } catch {}
  if (process.env.PROBE_PEER_MODE !== "1") {
    console.log(`[STAGE] ${line}`);
  }
}

let appRoot = path.resolve(__dirname, "..");
if (process.env.PROBE_DIST) {
  appRoot = path.join(profile, "app");
  fs.mkdirSync(appRoot, { recursive: true });
  const linkIfMissing = (src, dst) => {
    if (!fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
  };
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
            try {
              onEvent(JSON.parse(jsonText));
            } catch {}
          }
        }
      }
    } catch {}
  })();
  return () => {
    stopped = true;
    ac.abort();
  };
}

// ── Peer mode: second isolated hidden Electron process for cross-client sync ─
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
      userId: st.online.userId,
      connected: st.online.connected,
      ownedIds: st.online.owned.map((p) => p.id),
      activeStatus: st.online.active.status,
      activePreferenceId: st.online.active.preference_id,
      activePreferenceName: st.online.active.preference?.name || null,
      activeRevision: st.online.active.preference?.revision || null,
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
    try {
      cmd = JSON.parse(fs.readFileSync(controlFile, "utf8"));
    } catch {
      continue;
    }
    if (!cmd || cmd.seq <= lastCmdSeq) continue;
    lastCmdSeq = cmd.seq;
    logStage("peer_cmd", { seq: cmd.seq, op: cmd.op });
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

// ── Coordinator mode ─────────────────────────────────────────────────────────
async function startIsolatedBackend(sqlitePath, auditPath) {
  const script = path.resolve(__dirname, "probe-cobrowser-proxy-backend.py");
  const child = spawn("python3", [script], {
    env: {
      ...process.env,
      PROBE_SQLITE_PATH: sqlitePath,
      PROBE_AUDIT_PATH: auditPath,
      PROBE_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`backend startup timeout: ${stderr}`)), 15000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, idx)).port);
        } catch (e) {
          reject(e);
        }
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`backend exited early code=${code}: ${stderr}`));
    });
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
    for (const s of servers) {
      try { s.close(); } catch {}
    }
    for (const ch of ownedChildren) {
      try {
        if (ch && !ch.killed && ch.pid) process.kill(ch.pid, "SIGTERM");
      } catch {}
    }
  };

  setTimeout(() => {
    logStage("timeout_abort");
    cleanup();
    process.exit(2);
  }, 110000).unref();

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
    logStage("synthetic_servers_ready", {
      origin: origin.port,
      proxyA: proxyA.port,
      proxyB: proxyB.port,
      proxyC: proxyC.port,
      proxy407: proxy407.port,
      deadPort,
    });

    const proxy = require("../main/cobrowserProxy");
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

    await command("tab.new", { url: `http://one.direct.test:${origin.port}/init` });
    await command("view.setBounds", { x: 0, y: 60, width: 1080, height: 700 });
    await command("view.setVisible", { visible: true, owner: "pane" });
    let pageWc;
    await until(() => {
      pageWc = webContents.getAllWebContents().find((w) => w.getURL().includes(`:${origin.port}/init`));
      return pageWc && !pageWc.isLoading();
    }, "initial tab load");

    const fetchRouteViaTab = async (host, p = "/check") => {
      const targetUrl = `http://${host}:${origin.port}${p}?t=${Date.now()}`;
      await pageWc.loadURL(targetUrl);
      await until(() => !pageWc.isLoading(), `load ${host}`);
      return pageWc.executeJavaScript("document.title");
    };

    // ── Stage 1: Legacy local preservation + explicit import + credential rejection + no web leak ─
    await proxy.saveConfig({
      mode: "direct",
      server: { host: "127.0.0.1", port: proxyA.port, protocol: "http", auth: { username: "localuser", password: "local-secret-password" } },
      rules: [{ type: "host", pattern: "*.legacy.test", action: "proxy" }],
      fallback: "direct",
    });
    await proxy.setAuth({ userId: "acct_owner", serverBaseUrl: baseUrl, accessToken: "tok-owner-1", deviceId: "dev-owner-1" });
    assert.equal(proxy.publicState().online.owned.length, 0, "local rules must NOT be secretly uploaded on login");
    assert.equal(proxy.publicState().rules.length, 1, "legacy local rules preserved");
    assert.equal(proxy.publicState().server.auth.hasPassword, true, "local manual password preserved");

    // Reject proxy credentials in online scheme creation
    const credUrlRej = await proxy.createPreference({
      name: "bad-cred-url",
      sources: [{ name: "bad", address: `http://u:p@127.0.0.1:${proxyA.port}` }],
      default_route: "direct",
      rules: [],
    });
    assert.equal(credUrlRej.ok, false);
    assert.equal(credUrlRej.status, 422);
    const credObjRej = await proxy.createPreference({
      name: "bad-cred-obj",
      sources: [{ name: "bad", protocol: "http", host: "127.0.0.1", port: proxyA.port, auth: { username: "u", password: "p" } }],
      default_route: "direct",
      rules: [],
    });
    assert.equal(credObjRej.ok, false);
    assert.equal(credObjRej.status, 422);

    // Explicit import strips local credentials
    const imported = await proxy.importLocalToNewPreference({ name: "显式导入旧配置", activate: false });
    assert.equal(imported.ok, true);
    const dbRaw = fs.readFileSync(sqlitePath, "latin1");
    assert.equal(dbRaw.includes("local-secret-password"), false);
    assert.equal(dbRaw.includes("localuser"), false);
    assert.equal(proxy.publicState().mode, "direct");

    // Check web page isolation: no cobrowserProxy/flopsCore/tokens exposed to web page
    const webLeakCheck = await pageWc.executeJavaScript(`(() => ({
      hasCobrowserProxy: typeof window.cobrowserProxy !== 'undefined',
      hasFlopsCore: typeof window.flopsCore !== 'undefined',
      hasCobrowserChrome: typeof window.cobrowserChrome !== 'undefined',
      bodyText: document.body.innerText || '',
    }))()`);
    assert.equal(webLeakCheck.hasCobrowserProxy, false, "web page MUST NOT see window.cobrowserProxy");
    assert.equal(webLeakCheck.hasFlopsCore, false, "web page MUST NOT see window.flopsCore");
    assert.equal(webLeakCheck.hasCobrowserChrome, false, "web page MUST NOT see window.cobrowserChrome");
    evidence.checks.push("legacy_import_and_credential_rejection_and_web_isolation");
    logStage("stage1_pass", { webLeakCheck });

    // ── Stage 2: Template default + 2-source real traffic split + rename keeping stable ID ─
    const tplRes = await proxy.createPreference({ name: "模板方案" });
    assert.equal(tplRes.ok, true);
    const tpl = tplRes.preference;
    assert.equal(tpl.sources.length, 1);
    assert.equal(tpl.sources[0].name, "proxy");
    assert.equal(tpl.sources[0].address, "http://127.0.0.1:7890");
    assert.equal(tpl.default_route, tpl.sources[0].id);

    const srcAId = tpl.sources[0].id;
    const srcBId = "src_second_line";
    const updMulti = await proxy.updatePreference(tpl.id, {
      name: "双源分流",
      sources: [
        { id: srcAId, name: "proxy", address: `http://127.0.0.1:${proxyA.port}` },
        { id: srcBId, name: "proxy-b", address: `http://127.0.0.1:${proxyB.port}` },
      ],
      default_route: srcAId,
      rules: [
        { type: "host", pattern: "*.alpha.test", target: srcAId },
        { type: "host", pattern: "*.beta.test", target: srcBId },
        { type: "host", pattern: "*.direct.test", target: "direct" },
      ],
    });
    assert.equal(updMulti.ok, true);

    assert.equal(proxy.publicState().mode, "direct");
    const actOwner = await proxy.activatePreference({ preferenceId: tpl.id });
    assert.equal(actOwner.ok, true);
    assert.equal(actOwner.active.is_owner, true);
    assert.equal(actOwner.active.share_token_id, null);
    assert.equal(proxy.publicState().mode, "direct", "activating scheme must NOT switch mode");

    await proxy.setMode("auto");
    proxyA.hits.length = 0; proxyB.hits.length = 0; origin.hits.length = 0;
    assert.equal(await fetchRouteViaTab("a1.alpha.test", "/s1"), "SYNTH_PROXY_A");
    assert.equal(await fetchRouteViaTab("b1.beta.test", "/s2"), "SYNTH_PROXY_B");
    assert.equal(await fetchRouteViaTab("d1.direct.test", "/s3"), "DIRECT_ORIGIN");
    assert.equal(await fetchRouteViaTab("f1.other.test", "/s4"), "SYNTH_PROXY_A");
    // Verify neither account token nor local proxy credentials leaked in proxy headers
    for (const h of [...proxyA.hits, ...proxyB.hits, ...origin.hits]) {
      assert.equal(h.auth, "", "account token must NEVER be sent to target/proxy");
      assert.equal(h.proxyAuth, "", "local manual proxy credentials must NEVER be sent to online scheme proxy");
    }

    // Rename sources while preserving stable IDs -> real traffic split stays intact
    const renamed = await proxy.updatePreference(tpl.id, {
      name: "双源分流",
      sources: [
        { id: srcAId, name: "甲线路-已改名", address: `http://127.0.0.1:${proxyA.port}` },
        { id: srcBId, name: "乙线路-已改名", address: `http://127.0.0.1:${proxyB.port}` },
      ],
      default_route: srcAId,
      rules: [
        { type: "host", pattern: "*.alpha.test", target: srcAId },
        { type: "host", pattern: "*.beta.test", target: srcBId },
        { type: "host", pattern: "*.direct.test", target: "direct" },
      ],
    });
    assert.equal(renamed.ok, true);
    assert.equal(await fetchRouteViaTab("a2.alpha.test", "/r1"), "SYNTH_PROXY_A");
    assert.equal(await fetchRouteViaTab("b2.beta.test", "/r2"), "SYNTH_PROXY_B");

    // 407 proxy under online Auto scheme MUST NOT receive local manual credentials
    const scheme407 = (await proxy.createPreference({
      name: "测试407不发本机凭据",
      sources: [{ id: "src_407", name: "p407", address: `http://127.0.0.1:${proxy407.port}` }],
      default_route: "src_407",
      rules: [],
    })).preference;
    await proxy.activatePreference({ preferenceId: scheme407.id });
    proxy407.hits.length = 0;
    try { await pageWc.loadURL(`http://authcheck.alpha.test:${origin.port}/407`); } catch {}
    await wait(200);
    assert.ok(proxy407.hits.length >= 1, "407 proxy received initial probe");
    assert.equal(proxy407.hits.every((h) => h.proxyAuth === ""), true, "local manual auth MUST NOT be sent to online scheme 407 proxy");

    await proxy.activatePreference({ preferenceId: tpl.id });
    evidence.checks.push("template_two_source_split_rename_and_407_no_cred_leak");
    logStage("stage2_pass", {
      alpha: await ses.resolveProxy("http://a2.alpha.test/"),
      beta: await ses.resolveProxy("http://b2.beta.test/"),
      direct: await ses.resolveProxy("http://d1.direct.test/"),
      p407Hits: proxy407.hits.length,
    });

    // ── Stage 3: Same-account two hidden Electron processes: activation syncs, mode DOES NOT link ─
    const peerProfile = `/tmp/flops-probe-peer-${crypto.randomUUID().slice(0, 8)}`;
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
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let peerStderr = "";
    peerChild.stderr.on("data", (d) => { peerStderr += d.toString(); });
    peerChild.once("exit", (code) => {
      if (code && code !== 0) logStage("peer_exit_error", { code, peerStderr });
    });
    ownedChildren.push(peerChild);

    const readPeerStatus = () => {
      if (!fs.existsSync(peerStatus)) return null;
      try { return JSON.parse(fs.readFileSync(peerStatus, "utf8")); } catch { return null; }
    };
    const sendPeerCmd = async (seq, payload) => {
      fs.writeFileSync(peerControl, JSON.stringify({ seq, ...payload }));
      await until(() => readPeerStatus()?.ack === seq, `peer ack ${seq} (stderr=${peerStderr})`);
      return readPeerStatus();
    };

    await until(() => readPeerStatus()?.ready && readPeerStatus()?.activePreferenceId === tpl.id, `peer initial sync (stderr=${peerStderr})`, 300);
    assert.equal(readPeerStatus().mode, "direct", "peer mode starts direct (independent of Client 1 auto)");

    const scheme2 = (await proxy.createPreference({ name: "方案二-双窗联机同步" })).preference;
    await proxy.activatePreference({ preferenceId: scheme2.id });
    await until(() => readPeerStatus()?.activePreferenceId === scheme2.id, "peer SSE live activation sync");
    assert.equal(readPeerStatus().mode, "direct", "peer mode MUST stay direct after activation sync");

    await sendPeerCmd(1, { op: "setMode", mode: "proxy" });
    await wait(200);
    assert.equal(readPeerStatus().mode, "proxy");
    assert.equal(proxy.publicState().mode, "auto", "Client 1 mode MUST stay auto after peer switched to proxy");

    // Cross-account isolation on peer
    const peerSwitched = await sendPeerCmd(2, { op: "switchAccount", token: "tok-user-b", userId: "acct_b", deviceId: "dev-b" });
    assert.deepEqual(peerSwitched.ownedIds, []);
    assert.equal(peerSwitched.activeStatus, "none");
    await sendPeerCmd(3, { op: "exit" });

    await proxy.activatePreference({ preferenceId: tpl.id });
    evidence.checks.push("two_window_activation_sync_independent_mode_and_account_isolation");
    logStage("stage3_pass", { scheme2: scheme2.id, peerModePreserved: "direct->proxy while client1 stayed auto" });

    // ── Stage 4: Dual-account sharing, recipient address-change consent, and independent multi-token revocation ─
    const t1 = await proxy.createToken(tpl.id, "给用户B");
    const t2 = await proxy.createToken(tpl.id, "给用户C");
    assert.equal(t1.ok, true); assert.equal(t2.ok, true);
    assert.ok(t1.share_token.length >= 40 && t1.share_token !== t2.share_token);
    const dbTextTokens = fs.readFileSync(sqlitePath, "latin1");
    assert.equal(dbTextTokens.includes(t1.share_token), false);
    assert.equal(dbTextTokens.includes(t2.share_token), false);

    // Switch Client 1 to User B (acct_b)
    stopSse();
    await proxy.setAuth({ userId: "acct_b", serverBaseUrl: baseUrl, accessToken: "tok-user-b", deviceId: "dev-user-b" });
    stopSse = subscribeTestSse(baseUrl, "tok-user-b", (ev) => {
      if (ev.type === "cobrowser_proxy_preference_changed") void proxy.syncOnline({ reason: ev.reason });
    });

    // Unauthorized checks
    assert.equal((await proxy.previewShare({ preferenceId: tpl.id, shareToken: "wrong" })).status, 403);
    assert.equal((await proxy.activatePreference({ preferenceId: tpl.id })).status, 403);

    // Preview & activate with T1 while mode="proxy" -> mode MUST NOT change
    const prevB = await proxy.previewShare({ preferenceId: tpl.id, shareToken: t1.share_token });
    assert.equal(prevB.ok, true);
    assert.equal(prevB.preference.readonly, true);
    assert.ok(prevB.notice.includes("后续更新"));
    await proxy.setMode("proxy");
    const actB = await proxy.activatePreference({
      preferenceId: tpl.id,
      shareToken: t1.share_token,
      approvedAddresses: prevB.approved_addresses,
    });
    assert.equal(actB.ok, true);
    assert.equal(proxy.publicState().mode, "proxy", "activating shared scheme must NOT secretly switch mode");

    // Recipient cannot edit or re-share or revoke
    assert.equal((await proxy.updatePreference(tpl.id, { name: "hack", sources: prevB.preference.sources, default_route: "direct", rules: [] })).status, 403);
    assert.equal((await proxy.createToken(tpl.id, "reshare")).status, 403);
    assert.equal((await proxy.listTokens(tpl.id)).status, 403);
    assert.equal((await proxy.revokeToken(tpl.id, t1.token.id)).status, 403);

    // User B switches to auto -> real split works via T1
    await proxy.setMode("auto");
    assert.equal(await fetchRouteViaTab("b-a.alpha.test", "/t1a"), "SYNTH_PROXY_A");
    assert.equal(await fetchRouteViaTab("b-b.beta.test", "/t1b"), "SYNTH_PROXY_B");

    // CRITICAL SECURITY CHECK: Owner changes actual proxy address (srcA -> proxyC) WITHOUT User B's consent!
    const ownerMutateAddr = await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-owner-1" },
      body: JSON.stringify({
        name: "双源分流",
        sources: [
          { id: srcAId, name: "甲线路-换地址", address: `http://127.0.0.1:${proxyC.port}` },
          { id: srcBId, name: "乙线路-已改名", address: `http://127.0.0.1:${proxyB.port}` },
        ],
        default_route: srcAId,
        rules: [
          { type: "host", pattern: "*.alpha.test", target: srcAId },
          { type: "host", pattern: "*.beta.test", target: srcBId },
          { type: "host", pattern: "*.direct.test", target: "direct" },
        ],
      }),
    });
    assert.equal(ownerMutateAddr.status, 200);
    await until(() => proxy.publicState().online.active.status === "approval_required", "User B blocked on unconsented proxy address change");
    assert.equal(proxy.publicState().mode, "auto", "address-change block must NOT silently switch mode to direct");
    assert.deepEqual(proxy.publicState().online.active.unapproved_addresses, [`http://127.0.0.1:${proxyC.port}`]);
    assert.equal(await ses.resolveProxy("http://unapproved.alpha.test/"), "PROXY 127.0.0.1:1", "unapproved address must fail-closed, NOT hit proxyC or DIRECT");
    proxyC.hits.length = 0; origin.hits.length = 0;
    let blockedUnapproved = false;
    try { await pageWc.loadURL(`http://unapproved.alpha.test:${origin.port}/nope`); } catch { blockedUnapproved = true; }
    assert.equal(blockedUnapproved, true);
    assert.equal(proxyC.hits.length, 0, "traffic MUST NOT hit unconsented new proxy address");
    assert.equal(origin.hits.length, 0, "traffic MUST NOT silently fall back to DIRECT");

    // User B explicitly approves the new address -> resumes routing through proxyC!
    const approvedB = await proxy.approveActiveAddresses({
      approvedAddresses: [`http://127.0.0.1:${proxyC.port}`, `http://127.0.0.1:${proxyB.port}`],
    });
    assert.equal(approvedB.ok, true);
    assert.equal(approvedB.active.status, "active");
    assert.equal(await fetchRouteViaTab("approved.alpha.test", "/okc"), "SYNTH_PROXY_C");
    evidence.checks.push("shared_proxy_address_change_requires_explicit_recipient_consent");
    logStage("stage4_consent_pass", { newAddr: `http://127.0.0.1:${proxyC.port}` });

    // User C activates with T2 (explicitly consenting to current addresses proxyC + proxyB)
    const actCResp = await fetch(`${baseUrl}/api/cobrowser/proxy-preferences/active`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-user-c" },
      body: JSON.stringify({
        preference_id: tpl.id,
        share_token: t2.share_token,
        approved_addresses: [`http://127.0.0.1:${proxyC.port}`, `http://127.0.0.1:${proxyB.port}`],
      }),
    });
    assert.equal(actCResp.status, 200);

    // Owner revokes ONLY T1 -> User B immediately loses access, User C unaffected!
    const revokeT1Resp = await fetch(
      `${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}/tokens/${t1.token.id}/revoke`,
      { method: "POST", headers: { Authorization: "Bearer tok-owner-1" } },
    );
    assert.equal(revokeT1Resp.status, 200);
    await until(() => proxy.publicState().online.active.status === "revoked", "User B revoked via SSE");
    assert.equal(proxy.publicState().mode, "auto");
    assert.equal(proxy.publicState().online.active.preference, null);
    assert.equal(await ses.resolveProxy("http://revoked.alpha.test/"), "PROXY 127.0.0.1:1");
    proxyC.hits.length = 0; origin.hits.length = 0;
    let revokedBlocked = false;
    try { await pageWc.loadURL(`http://revoked.alpha.test:${origin.port}/blocked`); } catch { revokedBlocked = true; }
    assert.equal(revokedBlocked, true);
    assert.equal(proxyC.hits.length, 0);
    assert.equal(origin.hits.length, 0);

    const stateC1 = await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, {
      headers: { Authorization: "Bearer tok-user-c" },
    })).json();
    assert.equal(stateC1.active.status, "active");

    // Revoke T2 -> User C also revoked
    const revokeT2Resp = await fetch(
      `${baseUrl}/api/cobrowser/proxy-preferences/${tpl.id}/tokens/${t2.token.id}/revoke`,
      { method: "POST", headers: { Authorization: "Bearer tok-owner-1" } },
    );
    assert.equal(revokeT2Resp.status, 200);
    const stateC2 = await (await fetch(`${baseUrl}/api/cobrowser/proxy-preferences`, {
      headers: { Authorization: "Bearer tok-user-c" },
    })).json();
    assert.equal(stateC2.active.status, "revoked");
    assert.equal(stateC2.active.preference, null);
    evidence.checks.push("dual_account_sharing_and_independent_token_revocation");
    logStage("stage4_revocation_pass");

    // ── Stage 5: Revoked state & unreachable bad proxy STILL allow opening proxy menu + settings ─
    await command("chrome.toggle", { mode: "proxy", anchorX: 900 });
    let chromeWc;
    await until(() => {
      chromeWc = webContents.getAllWebContents().find((w) => w.getURL().includes("cobrowser-chrome"));
      return chromeWc && !chromeWc.isLoading();
    }, "chrome view load on revoked proxy");
    const chromeJs = (code) => chromeWc.executeJavaScript(code);
    await until(() => chromeJs("document.body.innerText.includes('口令已被撤销') && document.body.innerText.includes('打开设置恢复')"), "revoked banner in proxy dropdown");
    await chromeJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('打开设置恢复')); b.click(); })()`);
    await until(() => chromeJs("document.body.innerText.includes('在线 Auto 方案') && document.body.innerText.includes('清除失效激活')"), "settings modal recovery UI on revoked state");

    // Bad manual proxy (deadPort) -> failed navigation -> proxy menu + settings STILL open
    await chromeJs("window.cobrowserChrome.dismiss()");
    await proxy.saveConfig({ mode: "proxy", server: { host: "127.0.0.1", port: deadPort, protocol: "http" } });
    let badProxyFailed = false;
    try { await pageWc.loadURL(`http://broken.badproxy.test:${origin.port}/dead`); } catch { badProxyFailed = true; }
    assert.equal(badProxyFailed, true);
    const toggleRes = await command("chrome.toggle", { mode: "proxy", anchorX: 900 });
    assert.equal(toggleRes.visible, true);
    await until(() => chromeJs("document.body.innerText.includes('设置…')"), "proxy menu renders after bad proxy failure");
    await chromeJs(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '设置…'); b.click(); })()`);
    await until(() => chromeJs("document.body.innerText.includes('本机手动代理服务器') && document.body.innerText.includes('在线 Auto 方案')"), "settings modal opens after bad proxy failure");
    evidence.checks.push("bad_proxy_and_revoked_proxy_still_open_menu_and_settings");

    // Confirm raw share tokens never appear in device audit logs
    const auditText = fs.readFileSync(auditPath, "utf8");
    assert.equal(auditText.includes(t1.share_token), false);
    assert.equal(auditText.includes(t2.share_token), false);
    evidence.checks.push("no_raw_share_token_in_db_or_audit_logs");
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

app.whenReady().then(() => {
  if (process.env.PROBE_PEER_MODE === "1") {
    return runPeerClient();
  }
  return runCoordinator();
});

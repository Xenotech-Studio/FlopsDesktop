/** Isolated renderer probe; run: ./node_modules/.bin/electron scripts/test-cobrowser-relay-stats.js */
if (process.argv.includes("--live")) {
  runLiveProbe().catch((error) => { console.error(error); process.exitCode = 1; });
} else {
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");
const assert = require("assert/strict");
const root = path.resolve(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cobrowser-stats-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 600, height: 450, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
  let server;
  try {
    server = require("http").createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        res.end('{"ok":true}');
      }, 40);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await win.loadURL("about:blank");
    const code = require("@babel/core").transformFileSync(path.join(root, "src/components/CobrowserRelayStats.jsx"), {
      presets: [["@babel/preset-env", { targets: { electron: "40" }, modules: "commonjs" }], "@babel/preset-react"],
    }).code;
    await win.webContents.executeJavaScript(`
      window.requireFromRepo = require('module').createRequire(${JSON.stringify(path.join(root, "package.json"))});
      window.component = { exports: {} };
      new Function('require', 'module', 'exports', ${JSON.stringify(code)})(requireFromRepo, component, component.exports);
      window.React = requireFromRepo('react');
      window.root = requireFromRepo('react-dom/client').createRoot(document.body);
      window.statsRef = { current: component.exports.createRelayStats() };
      window.props = { statsRef, deviceName: '测试执行端', active: true, connected: true };
      window.renderBadge = () => root.render(React.createElement(component.exports.default, props));
      renderBadge();
    `);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const checks = await win.webContents.executeJavaScript(`
      (() => {
        const stats = statsRef.current;
        for (let i = 0; i < 12; i++) component.exports.recordRelayFrame(stats, { base64: 'A'.repeat(100000), waitMs: 20, capStep: 2, capQuality: 40, capMaxWidth: 1120 }, 96);
        stats.frames = 10; // Two received frames were discarded before drawing.
        stats.rttMs = 38; stats.rttAt = performance.now();
        return { bytes: stats.bytes, frames: stats.frames, transportMs: stats.transportMs, before: document.querySelector('summary').innerText };
      })()
    `);
    assert.equal(checks.bytes, 1200000);
    assert.equal(checks.frames, 10);
    assert.equal(checks.transportMs, 76);
    assert.match(checks.before, /— fps/); // Frame accumulation did not update React.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const live = await win.webContents.executeJavaScript(`document.querySelector('summary').click(); document.querySelector('details').innerText`);
    assert.match(live, /38 ms/);
    assert.match(live, /降档 2/);
    assert.match(live, /76 ms/);
    assert.match(live, /1\.2 MB\/s/);
    console.log("Rendered DOM (simulated relay samples):\n" + live);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const idle = await win.webContents.executeJavaScript(`document.querySelector('summary').innerText`);
    assert.match(idle, /0\.0 fps · 0\.0 KB\/s/);
    await win.webContents.executeJavaScript(`props = { ...props, legacy: true }; renderBadge();`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(await win.webContents.executeJavaScript(`document.querySelector('details').innerText`), /逐帧截图 · 低帧率/);
    await win.webContents.executeJavaScript(`props = { ...props, offline: true }; renderBadge();`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(await win.webContents.executeJavaScript(`document.querySelector('summary').innerText`), /— fps · — KB\/s · —.*离线/);
    // The network finishes while the renderer is busy for two seconds. A wall
    // clock around await must not become the RTT, and no TAO header is supplied.
    const measured = await win.webContents.executeJavaScript(`
      (async () => {
        const url = 'http://127.0.0.1:${server.address().port}/state?timing=' + performance.now();
        const pending = component.exports.measureRelayRequest(url, async () => (await fetch(url)).json());
        setTimeout(() => { const end = performance.now() + 2000; while (performance.now() < end) {} }, 10);
        return await pending;
      })()
    `);
    assert.equal(measured.result.ok, true);
    assert.ok(measured.timing.roundTripMs >= 2000, JSON.stringify(measured));
    assert.ok(measured.timing.rttMs > 0 && measured.timing.rttMs < 500, JSON.stringify(measured));
    assert.ok(measured.timing.viewerMs > 1500, JSON.stringify(measured));
    console.log("Blocked renderer (real HTTP, no Timing-Allow-Origin):", measured.timing);
    const fallback = await win.webContents.executeJavaScript(`
      (async () => {
        const saved = window.PerformanceObserver;
        window.PerformanceObserver = undefined;
        try { return (await component.exports.measureRelayRequest('unavailable', async () => ({ ok: true }))).timing; }
        finally { window.PerformanceObserver = saved; }
      })()
    `);
    assert.equal(fallback.rttMs, null);
    assert.equal(fallback.viewerMs, null);
    await win.webContents.executeJavaScript(`
      Object.assign(statsRef.current, ${JSON.stringify(measured.timing)}, { rttAt: performance.now() });
      props = { ...props, offline: false, legacy: false }; renderBadge();
    `);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const splitDom = await win.webContents.executeJavaScript(`document.querySelector('details').innerText`);
    assert.match(splitDom, /查看端忙/);
    assert.match(splitDom, /查看端处理 \/ 调度/);
    console.log("Split latency DOM:\n" + splitDom);
    console.log("PASS: payload accounting, drawn fps, throttling, idle zero, legacy, offline");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server?.close();
    win.destroy();
    app.exit(process.exitCode || 0);
  }
});

}

/** Real Mac → server → Windows executor probe, using the running viewer's session without
 * printing credentials. Creates/closes its own remote test tab and TEMP fixtures.
 * COBROWSER_CDP_PORT=... COBROWSER_DEVICE_ID=... node scripts/test-cobrowser-relay-stats.js --live
 * Old wall timing and corrected Resource Timing are paired on each identical request.
 */
async function runLiveProbe() {
  const fs = require("fs");
  const path = require("path");
  const port = Number(process.env.COBROWSER_CDP_PORT);
  const device = process.env.COBROWSER_DEVICE_ID;
  if (!port || !device) throw new Error("Set COBROWSER_CDP_PORT and COBROWSER_DEVICE_ID");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.url === (process.env.COBROWSER_VIEWER_URL || "http://localhost:4000/"));
  if (!target) throw new Error("Viewer target not found");
  const componentPath = path.resolve(__dirname, "../src/components/CobrowserRelayStats.jsx");
  const code = require("@babel/core").transformFileSync(componentPath, {
    presets: [["@babel/preset-env", { targets: { electron: "40" }, modules: "commonjs" }], "@babel/preset-react"],
  }).code;
  const Module = require("module");
  const compiled = new Module(componentPath, module);
  compiled.filename = componentPath;
  compiled.paths = module.paths;
  compiled._compile(code, componentPath);
  const measure = compiled.exports.measureRelayRequest.toString();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const requests = new Map();
  const network = [];
  const expression = `(${async function (measureRelayRequest, device) {
    const session = (await window.flopsCore.session()).session;
    const cid = `cobrowser-rtt-probe-${Date.now()}`;
    const relay = async (command, args = {}) => {
      const url = session.server_base_url.replace(/\/$/, "") + `/api/cobrowser/exec${command === "get_state" ? `?timing=${cid}` : ""}`;
      return measureRelayRequest(url, async () => {
        const res = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
          body: JSON.stringify({ device_id: device, conversation_id: cid, command, args }),
        });
        const result = await res.json();
        if (!res.ok || result.ok === false) throw new Error(`${command}: ${result.error || res.status}`);
        return result;
      });
    };
    // data: input is treated as a search by the browser address normalizer.
    // Use temporary file:// fixtures on the executor so the moving case really paints.
    const shell = async (script) => {
      const encoded = btoa(Array.from(script, (c) => c + "\0").join(""));
      const res = await fetch(session.server_base_url + "/api/cocoder/exec_command", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ device_id: device, command: `powershell -NoProfile -EncodedCommand ${encoded}` }),
      });
      const result = await res.json();
      if (!res.ok || result.ok === false || result.exit_code) throw new Error("Fixture command failed: " + JSON.stringify(result));
      return result;
    };
    const fixtureHtml = (moving) => `<html><title>Cobrowser RTT fixture</title><style>body{background:#eef}div{width:400px;height:300px;background:#58a;color:white;font-size:80px}</style><h1>Cobrowser RTT probe</h1><div>0</div>${moving ? "<script>let i=0;setInterval(()=>{const box=document.querySelector('div');box.textContent=++i;box.style.background='hsl('+i*17+' 70% 50%)'},80)</script>" : ""}</html>`;
    const created = await shell(`$d=Join-Path $env:TEMP '${cid}'; New-Item -ItemType Directory -Path $d -Force | Out-Null; ` +
      [false, true].map((moving) => `[IO.File]::WriteAllBytes((Join-Path $d '${moving ? "moving" : "static"}.html'),[Convert]::FromBase64String('${btoa(fixtureHtml(moving))}'));`).join(" ") +
      ` Write-Output (([Uri]((Join-Path $d 'static.html'))).AbsoluteUri)`);
    const staticUrl = String(created.stdout || created.output || "").trim().split(/\r?\n/).find((line) => line.startsWith("file:"));
    if (!staticUrl) throw new Error("Fixture URL missing: " + JSON.stringify(created));
    const longtasks = [];
    const observer = new PerformanceObserver((list) => longtasks.push(...list.getEntries().map((e) => ({ start: e.startTime, duration: e.duration }))));
    observer.observe({ type: "longtask" });
    const cases = [];
    let tab;
    try {
      tab = (await relay("tab.new", { url: "about:blank" })).result.id;
      for (const moving of [false, true]) {
        const pageUrl = moving ? staticUrl.replace("static.html", "moving.html") : staticUrl;
        await relay("navigate", { window_id: tab, url: pageUrl, wait: false });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await relay("frame.start", { quality: 55, maxWidth: 1600, maxHeight: 1200 });
        let stopped = false;
        const frames = { received: 0, bytes: 0, empty: 0 };
        const pump = async () => {
          while (!stopped) {
            const { result } = await relay("frame.next", { timeout_ms: 400 });
            if (result.base64) { frames.received++; frames.bytes += result.base64.length; }
            else frames.empty++;
          }
        };
        const pumps = [pump(), pump()];
        const samples = [];
        const start = performance.now();
        // Let startup/layout frames settle before measuring the static case.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        frames.received = 0; frames.bytes = 0; frames.empty = 0;
        try {
          for (let i = 0; i < 40; i++) {
            samples.push((await relay("get_state")).timing);
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        } finally {
          stopped = true;
          await Promise.all(pumps);
          await relay("frame.stop");
        }
        if (moving && frames.received < 10) throw new Error("Moving fixture did not produce enough frames");
        cases.push({ scenario: moving ? "moving" : "static", elapsedMs: performance.now() - start, frames, samples });
      }
      return { cases, longtasks };
    } finally {
      observer.disconnect();
      try { if (tab) await relay("tab.close", { id: tab }); }
      finally { await shell(`Remove-Item -LiteralPath (Join-Path $env:TEMP '${cid}') -Recurse -Force`); }
    }
  }})((${measure}), ${JSON.stringify(device)})`;
  try {
    const result = await new Promise((resolve, reject) => {
      ws.onerror = reject;
      ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        const p = message.params;
        if (message.method === "Network.requestWillBeSent" && p.request.url.includes("/api/cobrowser/exec?timing=cobrowser-rtt-probe-")) {
          const body = JSON.parse(p.request.postData || "{}");
          if (body.command === "get_state") requests.set(p.requestId, { start: p.timestamp });
        }
        if (message.method === "Network.responseReceived" && requests.has(p.requestId)) {
          Object.assign(requests.get(p.requestId), { timing: p.response.timing, protocol: p.response.protocol });
        }
        if (message.method === "Network.loadingFinished" && requests.has(p.requestId)) {
          const req = requests.get(p.requestId);
          network.push({ durationMs: (p.timestamp - req.start) * 1000, protocol: req.protocol, timing: req.timing });
        }
        if (message.id === 1) ws.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
        if (message.id === 2) {
          if (message.error || message.result.exceptionDetails) reject(new Error(JSON.stringify(message.error || message.result.exceptionDetails)));
          else resolve(message.result.result.value);
        }
      };
      ws.send(JSON.stringify({ id: 1, method: "Network.enable" }));
    });
    const percentile = (values, p) => {
      const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
      return Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
    };
    for (const test of result.cases) {
      test.summary = {};
      for (const key of ["roundTripMs", "rttMs", "viewerMs"]) test.summary[key] = {
        p50: percentile(test.samples.map((s) => s[key]), .5), p90: percentile(test.samples.map((s) => s[key]), .9),
      };
      console.log(test.scenario, JSON.stringify({ summary: test.summary, frames: test.frames }));
    }
    const output = process.env.COBROWSER_PROBE_OUTPUT || path.join(require("os").tmpdir(), "cobrowser-rtt-live.json");
    fs.writeFileSync(output, JSON.stringify({ ...result, network }, null, 2));
    console.log("Raw measurements:", output);
  } finally { ws.close(); }
}

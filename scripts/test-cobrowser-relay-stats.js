/** Isolated renderer probe; run: ./node_modules/.bin/electron scripts/test-cobrowser-relay-stats.js */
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
  try {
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
    console.log("PASS: payload accounting, drawn fps, throttling, idle zero, legacy, offline");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    win.destroy();
    app.exit(process.exitCode || 0);
  }
});

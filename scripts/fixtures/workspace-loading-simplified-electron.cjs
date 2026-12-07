const assert = require("node:assert/strict");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const root = process.argv.find((arg) => arg.startsWith("--probe-root="))?.slice("--probe-root=".length);

ipcMain.on("native-scroll:available", (event) => { event.returnValue = false; });
ipcMain.on("scroll-perf:available", (event) => { event.returnValue = false; });
ipcMain.on("browser:presentation-diagnostics-available", (event) => { event.returnValue = false; });
ipcMain.on("localSettings:hydrate", (event) => { event.returnValue = {}; });
ipcMain.on("localSettings:set", () => {});
ipcMain.handle("core:settings:getCobrowserZoom", async () => ({ ok: true, zoom: 1 }));
ipcMain.handle("core:ports:control", async () => ({ ok: true, forwards: [] }));
ipcMain.handle("cobrowserProxy:getState", async () => ({ ok: true }));
ipcMain.handle("cobrowserManagement:passwordSurface", async () => ({ ok: true }));
ipcMain.handle("cobrowserPrivate:embedded", async () => ({ ok: true, open: false }));
ipcMain.handle("browser:externalReferenceAction", async () => ({ ok: true }));
ipcMain.handle("browser:externalWaitAction", async () => ({ ok: true }));
ipcMain.handle("browser:iconAsset", async () => null);
ipcMain.handle("browser:command", async (_e, payload) => {
  if (payload?.command === "get_state") return { ok: true, result: { tabs: [], activeId: "" } };
  if (payload?.command === "bookmarks.list") return { ok: true, bookmarks: [] };
  return { ok: true, result: {} };
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const loaded = (win) =>
  new Promise((resolve, reject) => {
    win.webContents.once("did-finish-load", resolve);
    win.webContents.once("did-fail-load", (_e, code, message) => reject(new Error(`${code}: ${message}`)));
  });

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(root, "bridge/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const guard = setTimeout(() => {
    console.error("TIMEOUT: workspace-loading-simplified test exceeded 20s");
    app.exit(1);
  }, 20000);

  await Promise.all([loaded(win), win.loadFile(path.join(__dirname, "index.html"))]);
  await wait(80);

  // 1. CoPlanner project picker: immediate original loading text, ZERO .workspace-loading
  {
    const state = await win.webContents.executeJavaScript(`({
      hasWorkspaceLoading: Boolean(document.querySelector(".workspace-loading")),
      text: document.querySelector(".coplanner-picker__empty")?.textContent?.trim() || "",
    })`);
    assert.equal(state.hasWorkspaceLoading, false, "CoPlanner picker must not render inner .workspace-loading skeleton");
    assert.equal(state.text, "正在加载项目…", "CoPlanner picker must directly show original loading text");

    // Resolving empty projects transitions cleanly to empty text without flicker.
    await win.webContents.executeJavaScript(`window.__probe.resolveProjects([])`);
    await wait(60);
    const after = await win.webContents.executeJavaScript(`({
      hasWorkspaceLoading: Boolean(document.querySelector(".workspace-loading")),
      text: document.querySelector(".coplanner-picker__empty")?.textContent?.trim() || "",
    })`);
    assert.equal(after.hasWorkspaceLoading, false);
    assert.equal(after.text, "暂无项目。");
  }

  // 2. CoBrowser cross-device (!relayConnected): immediate original connecting text, ZERO .workspace-loading
  {
    await win.webContents.executeJavaScript(`
      window.__probe.setRemoteOnlyDevices(true);
      window.__probe.setBrowserDevice("remote-dev");
      window.__probe.setConvId("conv-remote");
      window.__probe.setFailSharedTabs(false);
      window.__probe.setMode("cobrowser");
    `);
    await wait(160);
    const cross = await win.webContents.executeJavaScript(`({
      hasWorkspaceLoading: Boolean(document.querySelector(".workspace-loading")),
      text: document.querySelector(".cobrowser-remote-empty")?.textContent?.trim() || "",
    })`);
    assert.equal(cross.hasWorkspaceLoading, false, "CoBrowser cross-device must not render inner .workspace-loading skeleton");
    assert.ok(
      cross.text.includes("正在连接「Remote Mac」的浏览器…"),
      `CoBrowser cross-device must show original connecting text immediately, got: ${cross.text}`,
    );
  }

  // 3. CoBrowser local bootstrap: ZERO .workspace-loading while pending; error state preserved on failure
  {
    await win.webContents.executeJavaScript(`
      window.__probe.setRemoteOnlyDevices(false);
      window.__probe.setBrowserDevice("local-dev");
      window.__probe.setConvId("conv-local");
      window.__probe.setFailSharedTabs(true);
      window.__probe.setMode("cobrowser");
    `);
    await wait(120);
    const pending = await win.webContents.executeJavaScript(`({
      hasWorkspaceLoading: Boolean(document.querySelector(".workspace-loading")),
    })`);
    assert.equal(pending.hasWorkspaceLoading, false, "CoBrowser local bootstrap must not render inner .workspace-loading skeleton");

    await win.webContents.executeJavaScript(`window.__probe.resolveSharedTabs()`);
    await wait(80);
    const failed = await win.webContents.executeJavaScript(`({
      hasWorkspaceLoading: Boolean(document.querySelector(".workspace-loading")),
      text: document.querySelector(".cobrowser-remote-empty")?.textContent?.trim() || "",
    })`);
    assert.equal(failed.hasWorkspaceLoading, false);
    assert.ok(failed.text.includes("无法读取此对话的标签页"), `expected failure message, got: ${failed.text}`);
  }

  // 3. CoCoder loading hint: no injected ::after mini-skeleton
  {
    await win.webContents.executeJavaScript(`window.__probe.setMode("cocoder-hint")`);
    await wait(60);
    const cocoder = await win.webContents.executeJavaScript(`(() => {
      const hint = document.querySelector(".left-pane-cocoder .cocoder-view-hint");
      const after = hint ? getComputedStyle(hint, "::after") : null;
      return {
        text: hint?.textContent?.trim() || "",
        afterContent: after ? after.content : null,
      };
    })()`);
    assert.equal(cocoder.text, "正在读取文件…");
    assert.equal(cocoder.afterContent, "none", "CoCoder loading hint must not draw ::after mini-skeleton");
  }

  clearTimeout(guard);
  win.destroy();
  console.log("PASS: collaboration panes show original loading texts directly with zero inner mini-skeletons");
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});

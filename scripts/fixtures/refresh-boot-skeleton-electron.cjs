const assert = require("node:assert/strict");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const root = process.argv.find((arg) => arg.startsWith("--probe-root="))?.slice("--probe-root=".length);

let settings = {
  "layout.cowriter.docPaneWidth": 640,
  "layout.cowriter.flowbasePaneWidth": 1100,
  "layout.cowriter.xwidePaneWidth": 1000,
};

ipcMain.on("native-scroll:available", (event) => {
  event.returnValue = false;
});
ipcMain.on("scroll-perf:available", (event) => {
  event.returnValue = false;
});
ipcMain.on("browser:presentation-diagnostics-available", (event) => {
  event.returnValue = false;
});
ipcMain.on("localSettings:hydrate", (event) => {
  event.returnValue = { ...settings };
});
ipcMain.on("localSettings:set", (event, patch) => {
  settings = { ...settings, ...patch };
});
let patchSeq = 10;
ipcMain.handle("core:chat:patchCowriterLayout", async (_event, body) => {
  patchSeq += 1;
  if (body?.layout_mode === "cobrowser" && body?.mode_only) {
    return { ok: true, cowriter_layout_seq: patchSeq, cowriter_layout: { active_mode: "cobrowser", cobrowser: { open: true } } };
  }
  return { ok: true, cowriter_layout_seq: patchSeq, cowriter_layout: { active_mode: "default" } };
});
ipcMain.handle("core:viewportState:get", async () => ({}));
ipcMain.handle("core:viewportState:set", async () => ({ ok: true }));
ipcMain.handle("app:window:ensureCowriterLayoutSize", async () => ({ ok: true }));
ipcMain.handle("cobrowser:listTabs", async () => ({ ok: true, tabs: [] }));
ipcMain.handle("cobrowser:state", async () => ({ ok: true, tabs: [], activeId: "" }));
ipcMain.handle("cobrowser:setBounds", async () => ({ ok: true }));
ipcMain.handle("cobrowser:setVisible", async () => ({ ok: true }));
ipcMain.handle("cobrowser:setChromeVisible", async () => ({ ok: true }));
ipcMain.handle("cobrowser:listDevices", async () => ({ ok: true, devices: [] }));
ipcMain.handle("browser:command", async () => ({ ok: true, tabs: [], activeId: "" }));
ipcMain.handle("browser:externalReferenceAction", async () => ({ ok: true }));
ipcMain.handle("browser:externalWaitAction", async () => ({ ok: true }));
ipcMain.handle("cobrowserPrivate:embedded", async () => ({ ok: true, open: false }));
ipcMain.handle("cobrowserManagement:passwordSurface", async () => ({ ok: true }));
ipcMain.handle("cobrowserProxy:getState", async () => ({ ok: true }));
ipcMain.handle("core:ports:control", async () => ({ ok: true, forwards: [] }));
ipcMain.handle("core:settings:getCobrowserZoom", async () => ({ ok: true, zoom: 1 }));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const loaded = (win) =>
  new Promise((resolve, reject) => {
    win.webContents.once("did-finish-load", resolve);
    win.webContents.once("did-fail-load", (_e, code, message) => reject(new Error(`${code}: ${message}`)));
  });

async function until(win, expression, message) {
  for (let i = 0; i < 120; i += 1) {
    if (await win.webContents.executeJavaScript(`Boolean(${expression})`)) return;
    await wait(25);
  }
  throw new Error(`timeout waiting for: ${message}`);
}

async function snapshot(win) {
  return win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector(".chat-body");
    const bootShell = document.querySelector("[data-boot-skeleton-mode]");
    const realShell = document.querySelector(".cowriter-doc-pane-shell:not([data-boot-skeleton-mode])");
    const activeShell = bootShell || realShell;
    const bootTree = document.querySelector("[data-boot-skeleton-tree]");
    const realTree = document.querySelector(".cowriter-external-tree-wrap:not([data-boot-skeleton-tree])");
    const chatMain = document.querySelector(".chat-body-main");
    const chatSkeleton = document.querySelector(".chat-skeleton--boot");
    const topBarCowriter = Boolean(document.querySelector(".chat-tab-layout--cowriter"));
    const innerWorkspaceLoading = document.querySelector(".workspace-loading");
    return {
      isSplit: Boolean(body && body.classList.contains("chat-body--cowriter")),
      isWideTree: Boolean(body && body.classList.contains("chat-body--cowriter-wide-tree")),
      topBarCowriter,
      hasChatSkeleton: Boolean(chatSkeleton),
      hasInnerWorkspaceLoading: Boolean(innerWorkspaceLoading),
      bootMode: bootShell ? bootShell.getAttribute("data-boot-skeleton-mode") : null,
      bootWidthBucket: bootShell ? bootShell.getAttribute("data-cowriter-width-bucket") : null,
      bootDocKind: bootShell ? bootShell.getAttribute("data-cowriter-doc-kind") : null,
      hasBootTree: Boolean(bootTree),
      hasRealTree: Boolean(realTree),
      hasRealShell: Boolean(realShell),
      shellWidth: activeShell ? Math.round(activeShell.getBoundingClientRect().width) : 0,
      chatLeft: chatMain ? Math.round(chatMain.getBoundingClientRect().left) : 0,
      bodyWidth: body ? Math.round(body.getBoundingClientRect().width) : 0,
    };
  })()`);
}

async function runRefreshCase(win, id, { width = 1850, height = 900 } = {}) {
  win.setContentSize(width, height);
  await wait(80);
  await win.webContents.executeJavaScript(`
    window.__probe.setHold(true);
    window.__probe.select(${JSON.stringify(id)});
    window.__probe.refresh(${JSON.stringify(id)});
  `);
  await until(win, `window.__probe.hasPendingGet(${JSON.stringify(id)})`, `pending getConversation for ${id}`);
  await wait(80);
  const boot = await snapshot(win);
  await win.webContents.executeJavaScript(`window.__probe.resolveGet(${JSON.stringify(id)})`);
  await until(win, `!document.querySelector(".chat-skeleton--boot")`, `hydration complete for ${id}`);
  await wait(120);
  const hydrated = await snapshot(win);
  return { boot, hydrated };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1850,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(root, "bridge/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const guard = setTimeout(() => {
    console.error("FAIL: electron probe timed out");
    app.exit(1);
  }, 30000);
  win.webContents.on("console-message", (_e, level, message) => {
    if (level >= 2) console.error(`[renderer:${level}] ${message}`);
  });
  await Promise.all([loaded(win), win.loadFile(path.join(__dirname, "index.html"))]);
  await until(win, "Boolean(window.__probe)", "probe bootstrap");

  // 1. CoBrowser: xwide pane (1000px > 960px CSS narrow cap), NO external tree sidebar, matches hydrated geometry
  {
    const { boot, hydrated } = await runRefreshCase(win, "cobrowser", { width: 1850 });
    assert.equal(boot.isSplit, true, "CoBrowser boot must use split layout");
    assert.equal(boot.topBarCowriter, true, "CoBrowser boot must keep top-bar split padding");
    assert.equal(boot.bootMode, "cobrowser");
    assert.equal(boot.bootWidthBucket, "xwide");
    assert.equal(boot.bootDocKind, "flowbase");
    assert.equal(boot.hasBootTree, false, "CoBrowser boot must never show external tree sidebar");
    assert.equal(boot.isWideTree, false);
    assert.equal(boot.shellWidth, 1000, "CoBrowser boot width must use xwide bucket (1000px, not 960px cap)");
    assert.equal(hydrated.isSplit, true);
    assert.equal(hydrated.hasRealShell, true);
    assert.equal(hydrated.hasRealTree, false);
    assert.equal(hydrated.shellWidth, boot.shellWidth, "CoBrowser boot width must match hydrated width");
    assert.ok(Math.abs(hydrated.chatLeft - boot.chatLeft) <= 2, "CoBrowser chat column must not jump");
  }

  // 2. CoPlanner: wide window shows xwide pane + external tree; narrower window hides external tree
  {
    const { boot, hydrated } = await runRefreshCase(win, "coplanner", { width: 1850 });
    assert.equal(boot.bootMode, "coplanner");
    assert.equal(boot.shellWidth, 1000);
    assert.equal(boot.hasBootTree, true, "CoPlanner boot shows external tree when wide enough");
    assert.equal(hydrated.hasRealTree, true);
    assert.equal(hydrated.shellWidth, boot.shellWidth);

    const narrow = await runRefreshCase(win, "coplanner", { width: 1500 });
    assert.equal(narrow.boot.bootMode, "coplanner");
    assert.equal(narrow.boot.hasBootTree, false, "CoPlanner boot hides external tree when window cannot fit");
    assert.equal(narrow.hydrated.hasRealTree, false);
    assert.equal(narrow.hydrated.shellWidth, narrow.boot.shellWidth);
  }

  // 3. CoCoder: file tab uses narrow bucket (640px); git tab uses flowbase wide bucket (1100px)
  {
    const fileCase = await runRefreshCase(win, "cocoderFile", { width: 1850 });
    assert.equal(fileCase.boot.bootMode, "cocoder");
    assert.equal(fileCase.boot.shellWidth, 640);
    assert.equal(fileCase.boot.hasBootTree, true);
    assert.equal(fileCase.hydrated.shellWidth, 640);
    assert.equal(fileCase.hydrated.hasRealTree, true);

    const gitCase = await runRefreshCase(win, "cocoderGit", { width: 1950 });
    assert.equal(gitCase.boot.bootMode, "cocoder");
    assert.equal(gitCase.boot.bootDocKind, "flowbase");
    assert.equal(gitCase.boot.shellWidth, 1100);
    assert.equal(gitCase.hydrated.shellWidth, 1100);
  }

  // 4. CoWriter: normal doc (640px) & flowbase doc (1100px via snapshot)
  {
    const docCase = await runRefreshCase(win, "cowriterDoc", { width: 1850 });
    assert.equal(docCase.boot.bootMode, "cowriter");
    assert.equal(docCase.boot.shellWidth, 640);
    assert.equal(docCase.boot.hasBootTree, true);
    assert.equal(docCase.hydrated.shellWidth, 640);

    const fbCase = await runRefreshCase(win, "cowriterFlowbase", { width: 1950 });
    assert.equal(fbCase.boot.bootMode, "cowriter");
    assert.equal(fbCase.boot.bootDocKind, "flowbase");
    assert.equal(fbCase.boot.shellWidth, 1100);
    assert.equal(fbCase.hydrated.shellWidth, 1100);
  }

  // 5. Unknown / default / empty / placeholder-only states must fail closed (centered chat skeleton only)
  for (const id of ["plainNull", "plainDefault", "unknownMode", "cocoderPlaceholderOnly"]) {
    const { boot } = await runRefreshCase(win, id, { width: 1850 });
    assert.equal(boot.isSplit, false, `${id} must not guess split layout`);
    assert.equal(boot.bootMode, null, `${id} must not mount boot workspace skeleton`);
    assert.equal(boot.hasBootTree, false, `${id} must not mount boot tree`);
    assert.equal(boot.hasChatSkeleton, true, `${id} should still show chat skeleton`);
  }

  // 6. Freshness after local open/close + Cmd+R refresh
  {
    await win.webContents.executeJavaScript(`
      window.__probe.applyLocalLayoutPatch("plainNull", { layout_mode: "cobrowser", mode_only: true })
    `);
    const opened = await runRefreshCase(win, "plainNull", { width: 1850 });
    assert.equal(opened.boot.bootMode, "cobrowser", "freshly opened CoBrowser must appear on Cmd+R");
    assert.equal(opened.boot.shellWidth, 1000);
    assert.equal(opened.boot.hasBootTree, false);

    await win.webContents.executeJavaScript(`
      window.__probe.applyLocalLayoutPatch("plainNull", { layout_mode: "cobrowser" })
    `);
    const closed = await runRefreshCase(win, "plainNull", { width: 1850 });
    assert.equal(closed.boot.bootMode, null, "closed CoBrowser must not linger on Cmd+R");
    assert.equal(closed.boot.isSplit, false);
  }

  clearTimeout(guard);
  win.destroy();
  console.log("PASS: refresh boot skeleton verified across CoBrowser, CoPlanner, CoCoder, CoWriter, and unknown states");
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});

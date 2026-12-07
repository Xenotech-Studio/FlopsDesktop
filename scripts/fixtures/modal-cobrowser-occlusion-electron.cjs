const assert = require("node:assert/strict");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const root = process.argv.find((arg) => arg.startsWith("--probe-root="))?.slice("--probe-root=".length);

const STILL_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let settings = {
  "layout.cowriter.docPaneWidth": 640,
  "layout.cowriter.flowbasePaneWidth": 1000,
  "layout.cowriter.xwidePaneWidth": 1000,
};

const browserState = {
  visibleByConv: {},
  reasonByConv: {},
  stillRequests: [],
  visibilityEvents: [],
  navigationEvents: [],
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
ipcMain.on("localSettings:set", (_event, patch) => {
  settings = { ...settings, ...patch };
});
ipcMain.handle("core:viewportState:get", async () => ({}));
ipcMain.handle("core:viewportState:set", async () => ({ ok: true }));
ipcMain.handle("app:window:ensureCowriterLayoutSize", async () => ({ ok: true }));
ipcMain.handle("core:chat:patchCowriterLayout", async () => ({ ok: true, cowriter_layout_seq: 2 }));
ipcMain.handle("core:settings:getCobrowserZoom", async () => ({ ok: true, zoom: 1 }));
ipcMain.handle("core:ports:control", async () => ({ ok: true, forwards: [] }));
ipcMain.handle("cobrowserProxy:getState", async () => ({ ok: true }));
ipcMain.handle("cobrowserManagement:passwordSurface", async () => ({ ok: true }));
ipcMain.handle("cobrowserPrivate:embedded", async () => ({ ok: true, open: false }));
ipcMain.handle("browser:externalReferenceAction", async () => ({ ok: true }));
ipcMain.handle("browser:externalWaitAction", async () => ({ ok: true }));
ipcMain.handle("browser:iconAsset", async () => null);
ipcMain.handle("core:conversationAudio:get", async () => ({ ok: true, audible: false, revision: 0 }));
ipcMain.handle("conversation-audio:snapshot", async () => ({ audible: [], revision: 0 }));

ipcMain.handle("browser:command", async (_event, payload) => {
  const { command, args, conversationId } = payload || {};
  const cid = String(conversationId || "");
  if (command === "get_state") {
    return {
      ok: true,
      result: {
        tabs: [
          {
            id: `win-${cid}`,
            title: `Example ${cid}`,
            url: `https://example.com/${cid}`,
            canGoBack: false,
            canGoForward: false,
            loading: false,
          },
        ],
        activeId: `win-${cid}`,
      },
    };
  }
  if (command === "view.viewportStill") {
    browserState.stillRequests.push({ cid, at: Date.now() });
    return { ok: true, result: { still: STILL_DATA_URL } };
  }
  if (command === "view.setVisible") {
    const visible = Boolean(args?.visible);
    const reason = String(args?.reason || "");
    browserState.visibleByConv[cid] = visible;
    browserState.reasonByConv[cid] = reason;
    browserState.visibilityEvents.push({ cid, visible, owner: args?.owner || "", reason });
    return { ok: true, visible };
  }
  if (command === "navigate" || command === "reload" || command === "sharedtab.reload") {
    browserState.navigationEvents.push({ cid, command, args });
    return { ok: true };
  }
  if (command === "windows.forConversation") {
    return { ok: true, result: { windows: [] } };
  }
  if (command === "bookmarks.list") {
    return { ok: true, bookmarks: [] };
  }
  return { ok: true, result: {} };
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const loaded = (win) =>
  new Promise((resolve, reject) => {
    win.webContents.once("did-finish-load", resolve);
    win.webContents.once("did-fail-load", (_e, code, message) => reject(new Error(`${code}: ${message}`)));
  });

async function until(fn, message, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await wait(25);
  }
  throw new Error(`timeout waiting for: ${message}`);
}

/** Simulates a real human mouse click with an 80ms gap between pointerdown and mouseup/click.
 *  This specifically reproduces the bug where pointerdown's rAF ran BEFORE React's onClick mounted the modal. */
async function delayedClickBySelector(win, selector) {
  const found = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", init));
    el.dispatchEvent(new MouseEvent("mousedown", init));
    return true;
  })()`);
  assert.equal(found, true, `expected element matching ${selector}`);
  await wait(80);
  await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return;
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerup", init));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.click();
  })()`);
}

async function delayedClickMenuItem(win, text) {
  const ok = await win.webContents.executeJavaScript(`(() => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    const el = items.find((n) => (n.textContent || "").includes(${JSON.stringify(text)}));
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", init));
    el.dispatchEvent(new MouseEvent("mousedown", init));
    return true;
  })()`);
  assert.equal(ok, true, `expected menuitem containing "${text}"`);
  await wait(80);
  await win.webContents.executeJavaScript(`(() => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    const el = items.find((n) => (n.textContent || "").includes(${JSON.stringify(text)}));
    if (!el) return;
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerup", init));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.click();
  })()`);
}

async function domSnapshot(win) {
  return win.webContents.executeJavaScript(`(() => {
    const anchor = document.querySelector(".chat-panel-layer.is-active .cobrowser-viewport-anchor");
    const still = document.querySelector(".chat-panel-layer.is-active .cobrowser-viewport-still");
    const diag = document.querySelector(".conv-diag-modal-backdrop");
    const branch = document.querySelector(".branch-confirm-backdrop");
    const rename = document.querySelector(".rename-modal-backdrop");
    const confirm = document.querySelector(".confirm-dialog-overlay, .confirm-dialog-backdrop");
    let topAtAnchorCenter = null;
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      const top = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2)[0];
      topAtAnchorCenter = top ? top.className || top.tagName : null;
    }
    return {
      hasAnchor: Boolean(anchor && anchor.getBoundingClientRect().width > 10),
      hasStill: Boolean(still),
      stillZ: still ? Number(getComputedStyle(still).zIndex) || 0 : 0,
      diagInBody: Boolean(diag && diag.parentElement === document.body),
      diagZ: diag ? Number(getComputedStyle(diag).zIndex) || 0 : 0,
      branchInBody: Boolean(branch && branch.parentElement === document.body),
      branchZ: branch ? Number(getComputedStyle(branch).zIndex) || 0 : 0,
      hasRename: Boolean(rename),
      hasConfirm: Boolean(confirm),
      topAtAnchorCenter,
      occluded: window.__probe.isBrowserOccluded(),
      claimCount: window.__probe.claimCount(),
      privateOccluded: window.__probe.getPrivateOccluded(),
      activeId: window.__probe.getActiveId(),
    };
  })()`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(root, "bridge/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const guard = setTimeout(() => {
    console.error("TIMEOUT: modal-cobrowser-occlusion test exceeded 25s");
    app.exit(1);
  }, 25000);

  win.webContents.on("console-message", (event) => {
    if (event.level === "warning" || event.level === "error") console.error("[renderer]", event.message);
  });

  const done = loaded(win);
  await win.loadFile(path.join(__dirname, "index.html"));
  await done;

  // Wait for conv-a CoBrowserPane to mount and present live native WebContentsView.
  await until(async () => browserState.visibleByConv["conv-a"] === true, "conv-a CoBrowser visible=true");
  {
    const s = await domSnapshot(win);
    assert.equal(s.hasAnchor, true, "conv-a anchor should be visible");
    assert.equal(s.hasStill, false, "no viewportStill before modal opens");
    assert.equal(s.occluded, false, "no occlusion claim before modal opens");
    assert.equal(s.claimCount, 0);
  }

  // ── 1. ConversationDiagModal ("复制诊断资料发给开发者") via delayed click ──
  await delayedClickBySelector(win, ".conv-header-menu-trigger");
  await delayedClickMenuItem(win, "复制诊断资料发给开发者");

  await until(
    async () => browserState.visibleByConv["conv-a"] === false && (await domSnapshot(win)).hasStill,
    "conv-a CoBrowser yields with viewportStill when ConversationDiagModal opens",
  );
  {
    const s = await domSnapshot(win);
    assert.equal(s.diagInBody, true, "ConversationDiagModal must portal to document.body");
    assert.equal(s.occluded, true, "browserOcclusionRegistry must report occluded=true");
    assert.equal(s.privateOccluded, true, "private pane subscriber must also see occluded=true");
    assert.equal(s.claimCount, 1);
    assert.ok(s.diagZ > s.stillZ, `diag z-index (${s.diagZ}) must exceed still z-index (${s.stillZ})`);
    assert.match(String(s.topAtAnchorCenter || ""), /conv-diag-modal/, "diag modal must sit on top of anchor center");
    assert.equal(browserState.reasonByConv["conv-a"], "yield:overlay");
  }

  // Click checkbox inside ConversationDiagModal (triggers pointerdown/presence.occluded), then close via × button.
  await delayedClickBySelector(win, ".conv-diag-modal-checkbox input");
  await wait(40);
  const closeStart = Date.now();
  await delayedClickBySelector(win, ".conv-diag-modal-close");
  await until(async () => browserState.visibleByConv["conv-a"] === true, "conv-a CoBrowser restores after closing diag modal");
  const closeElapsed = Date.now() - closeStart;
  {
    const s = await domSnapshot(win);
    assert.equal(s.diagInBody, false);
    assert.equal(s.hasStill, false, "still image must clear on restore");
    assert.equal(s.occluded, false);
    assert.equal(s.privateOccluded, false);
    assert.equal(s.claimCount, 0);
    assert.ok(closeElapsed < 350, `restore after closing diag modal should be immediate, took ${closeElapsed}ms`);
  }

  // ── 2. BranchConfirmModal ("在新对话续聊") via delayed click ──
  await delayedClickBySelector(win, ".conv-header-menu-trigger");
  await delayedClickMenuItem(win, "在新对话续聊");

  await until(
    async () => browserState.visibleByConv["conv-a"] === false && (await domSnapshot(win)).hasStill,
    "conv-a CoBrowser yields with viewportStill when BranchConfirmModal opens",
  );
  {
    const s = await domSnapshot(win);
    assert.equal(s.branchInBody, true, "BranchConfirmModal must portal to document.body");
    assert.equal(s.occluded, true);
    assert.equal(s.privateOccluded, true);
    assert.equal(s.claimCount, 1);
    assert.ok(s.branchZ > s.stillZ, `branch z-index (${s.branchZ}) must exceed still z-index (${s.stillZ})`);
    assert.match(String(s.topAtAnchorCenter || ""), /branch-confirm/, "branch modal must sit on top of anchor center");
    assert.equal(browserState.reasonByConv["conv-a"], "yield:overlay");
  }

  // Cancel BranchConfirmModal -> CoBrowser immediately restores.
  await delayedClickBySelector(win, ".branch-confirm-btn--cancel");
  await until(async () => browserState.visibleByConv["conv-a"] === true, "conv-a CoBrowser restores after cancelling BranchConfirmModal");
  {
    const s = await domSnapshot(win);
    assert.equal(s.branchInBody, false);
    assert.equal(s.hasStill, false);
    assert.equal(s.occluded, false);
    assert.equal(s.claimCount, 0);
  }

  // ── 3. Multi-modal stacking (diag + extra claim + ConfirmDialog) ──
  await delayedClickBySelector(win, ".conv-header-menu-trigger");
  await delayedClickMenuItem(win, "复制诊断资料发给开发者");
  await until(async () => browserState.visibleByConv["conv-a"] === false, "diag modal yields CoBrowser");
  const eventsBeforeStack = browserState.visibilityEvents.length;

  await win.webContents.executeJavaScript(`
    window.__probe.acquireExtraClaim();
    window.__probe.setConfirmOpen(true);
  `);
  await wait(80);
  {
    const s = await domSnapshot(win);
    assert.equal(s.claimCount, 2, "diag + extra claim should hold 2 independent claims");
    assert.equal(s.hasConfirm, true);
    assert.equal(browserState.visibleByConv["conv-a"], false);
  }

  // Close diag modal while extra claim + ConfirmDialog remain open -> MUST stay yielded!
  await delayedClickBySelector(win, ".conv-diag-modal-close");
  await wait(80);
  {
    const s = await domSnapshot(win);
    assert.equal(s.diagInBody, false);
    assert.equal(s.claimCount, 1, "extra claim must remain held");
    assert.equal(s.occluded, true);
    assert.equal(browserState.visibleByConv["conv-a"], false, "CoBrowser must NOT prematurely restore while stacked modal/claim open");
  }

  // Release extra claim while ConfirmDialog still open -> presence.occluded keeps CoBrowser yielded!
  await win.webContents.executeJavaScript(`window.__probe.releaseExtraClaim()`);
  await wait(80);
  {
    const s = await domSnapshot(win);
    assert.equal(s.claimCount, 0);
    assert.equal(s.hasConfirm, true);
    assert.equal(browserState.visibleByConv["conv-a"], false, "CoBrowser must stay yielded while ConfirmDialog covers anchor");
  }

  // Snapshot event count BEFORE closing the final stacked modal so we assert zero flashes during stacking.
  const eventsBeforeConfirmClose = browserState.visibilityEvents.length;
  const visibleDuringStack = browserState.visibilityEvents
    .slice(eventsBeforeStack, eventsBeforeConfirmClose)
    .filter((e) => e.cid === "conv-a" && e.visible === true);
  assert.equal(visibleDuringStack.length, 0, "CoBrowser must never flash visible during nested modal transitions");

  // Close ConfirmDialog -> NOW CoBrowser restores cleanly!
  await win.webContents.executeJavaScript(`window.__probe.setConfirmOpen(false)`);
  await until(async () => browserState.visibleByConv["conv-a"] === true, "CoBrowser restores once all stacked modals close");

  // ── 4. Conversation switch while ConversationDiagModal is open ──
  await delayedClickBySelector(win, ".conv-header-menu-trigger");
  await delayedClickMenuItem(win, "复制诊断资料发给开发者");
  await until(async () => browserState.visibleByConv["conv-a"] === false, "conv-a yields for diag modal");

  const eventsBeforeSwitch = browserState.visibilityEvents.length;
  await win.webContents.executeJavaScript(`window.__probe.selectConversation("conv-b")`);
  await wait(160);
  {
    const s = await domSnapshot(win);
    assert.equal(s.activeId, "conv-b");
    assert.equal(s.diagInBody, true, "diag modal stays open across conversation switch");
    assert.equal(s.occluded, true);
    const convBShownWhileOpen = browserState.visibilityEvents
      .slice(eventsBeforeSwitch)
      .filter((e) => e.cid === "conv-b" && e.visible === true);
    assert.equal(convBShownWhileOpen.length, 0, "conv-b CoBrowser must NEVER appear while modal is open");
    assert.equal(browserState.visibleByConv["conv-a"], false, "conv-a must remain hidden");
  }

  // Close modal -> ONLY conv-b restores, conv-a stays hidden!
  await delayedClickBySelector(win, ".conv-diag-modal-close");
  await until(async () => browserState.visibleByConv["conv-b"] === true, "conv-b restores after closing modal");
  assert.equal(browserState.visibleByConv["conv-a"], false, "inactive conv-a must remain hidden");

  // ── 5. BranchConfirmModal busy (fork in progress) -> confirm -> switches to new conv ──
  await delayedClickBySelector(win, ".conv-header-menu-trigger");
  await delayedClickMenuItem(win, "在新对话续聊");
  await until(async () => browserState.visibleByConv["conv-b"] === false, "conv-b yields for BranchConfirmModal");
  await delayedClickBySelector(win, ".branch-confirm-btn--proceed");
  await until(async () => win.webContents.executeJavaScript(`window.__probe.hasPendingContinue()`), "fork request in flight");
  await wait(80);
  assert.equal(browserState.visibleByConv["conv-b"], false, "conv-b must stay yielded while fork is busy");
  assert.equal(await win.webContents.executeJavaScript(`window.__probe.isBrowserOccluded()`), true);

  await win.webContents.executeJavaScript(`window.__probe.resolveContinue()`);
  await until(async () => (await domSnapshot(win)).activeId === "conv-forked", "switched to conv-forked after confirm");
  await wait(80);
  {
    const s = await domSnapshot(win);
    assert.equal(s.branchInBody, false, "BranchConfirmModal closes on fork success");
    assert.equal(s.occluded, false, "occlusion claim released after fork success");
    assert.equal(s.claimCount, 0);
    assert.equal(browserState.visibleByConv["conv-b"], false, "old conv-b stays hidden after switching to conv-forked");
  }

  // ── 6. Existing modal non-regression: RenameConversationModal over conv-a CoBrowser ──
  await win.webContents.executeJavaScript(`window.__probe.selectConversation("conv-a")`);
  await until(async () => browserState.visibleByConv["conv-a"] === true, "conv-a restored for rename check");
  await win.webContents.executeJavaScript(`window.__probe.openRenameForActive()`);
  await wait(60);
  await delayedClickMenuItem(win, "重命名");
  await until(
    async () => browserState.visibleByConv["conv-a"] === false && (await domSnapshot(win)).hasRename,
    "existing RenameConversationModal still yields CoBrowser",
  );
  await delayedClickBySelector(win, ".rename-modal-btn--cancel");
  await until(async () => browserState.visibleByConv["conv-a"] === true, "CoBrowser restores after closing RenameConversationModal");

  // Webpage itself must never have been navigated or reloaded across all modal transitions.
  assert.equal(browserState.navigationEvents.length, 0, "opening/closing modals must never reload or navigate webpage");

  clearTimeout(guard);
  win.destroy();
  console.log("PASS: ConversationDiagModal & BranchConfirmModal CoBrowser occlusion, stacking, conversation switch, and existing modals verified");
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});

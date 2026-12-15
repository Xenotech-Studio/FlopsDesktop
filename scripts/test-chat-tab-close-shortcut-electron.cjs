// Real Electron cross-platform test for Cmd+W (macOS) / Ctrl+W (Windows) closing
// the active top conversation tab without closing the Desktop main window.
// Mounts real ChatTab.jsx + real useShortcutHost + real ShortcutSettings.jsx +
// real Electron Menu / BrowserWindow / WebContentsView in isolated userData dirs.
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert/strict");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");

function buildHarness(outDir) {
  const stubDir = path.join(outDir, "stubs");
  fs.mkdirSync(stubDir, { recursive: true });

  // Mounts inside real ChatTab's panel layer: mirrors real composer, xterm, and unmount draft flush.
  fs.writeFileSync(
    path.join(stubDir, "ChatConversationPanel.jsx"),
    `
import React, { useEffect, useRef } from "react";
export default function ChatConversationPanelStub({ panelId, isActive }) {
  const draftRef = useRef("");
  useEffect(() => {
    draftRef.current = panelId === "c3" ? "unsent draft text" : "";
    return () => {
      if (draftRef.current && window.__testState) {
        window.__testState.flushedDrafts.push({ id: panelId, text: draftRef.current });
      }
    };
  }, [panelId]);
  return (
    <div data-testid="panel-stub" data-panel-id={panelId || ""} data-active={isActive ? "1" : "0"}>
      <div
        id={"composer-" + (panelId || "welcome")}
        className="composer-editable"
        contentEditable="true"
        suppressContentEditableWarning
        tabIndex={0}
      >
        {panelId === "c3" ? "unsent draft text" : ""}
      </div>
      <div className="xterm">
        <textarea
          id={"xterm-" + (panelId || "welcome")}
          onKeyDown={(e) => {
            window.__testState?.xtermKeys.push({
              panelId,
              key: e.key,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
            });
          }}
        />
      </div>
    </div>
  );
}
`,
  );
  fs.writeFileSync(path.join(stubDir, "ProjectWorkspace.jsx"), `import React from "react"; export default function Stub() { return <div data-testid="project-workspace">Project</div>; }`);
  fs.writeFileSync(path.join(stubDir, "ProjectChatDock.jsx"), `import React from "react"; export default function Stub() { return null; }`);
  fs.writeFileSync(path.join(stubDir, "DocsWorkspace.jsx"), `import React from "react"; export default function Stub() { return <div data-testid="docs-workspace">Docs</div>; }`);

  fs.writeFileSync(
    path.join(outDir, "entry.jsx"),
    `
import React, { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ChatTab from ${JSON.stringify(path.join(root, "src/components/ChatTab.jsx"))};
import ShortcutSettings from ${JSON.stringify(path.join(root, "src/components/ShortcutSettings.jsx"))};
import { useShortcutHost, saveKeymap, getBinding } from ${JSON.stringify(path.join(root, "src/shortcuts/store.js"))};
import { acquireEscClaim } from ${JSON.stringify(path.join(root, "src/lib/escClaimRegistry.js"))};
import { RemoteMicProvider } from ${JSON.stringify(path.join(root, "src/lib/remoteMicStore.jsx"))};
import { LocalDictationProvider } from ${JSON.stringify(path.join(root, "src/lib/localDictationStore.jsx"))};

window.__testState = {
  deleteCalls: [],
  flushedDrafts: [],
  xtermKeys: [],
};

function HarnessApp() {
  const coreApi = window.flopsCore;
  useShortcutHost(coreApi);

  const [activeTab, setActiveTab] = useState("chat");
  const [selectedProject, setSelectedProject] = useState(null);
  const [docsOpen, setDocsOpen] = useState(false);
  const [conversationList, setConversationList] = useState([
    { id: "c1", title: "对话一", collapsed: false },
    { id: "c2", title: "对话二", collapsed: false },
    { id: "c3", title: "对话三", collapsed: false },
  ]);
  const [conversationId, setConversationId] = useState("c2");
  const [panelStreamingById, setPanelStreamingById] = useState({});
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const [tabContextMenu, setTabContextMenu] = useState(null);
  const [ariaModalOpen, setAriaModalOpen] = useState(false);
  const [jsDialogOpen, setJsDialogOpen] = useState(false);
  const nativeDialogRef = useRef(null);
  const escClaimReleaseRef = useRef(null);
  const convListRef = useRef(conversationList);
  convListRef.current = conversationList;

  const closeConversationTab = useCallback((id) => {
    if (!id) return;
    const prev = convListRef.current;
    const idx = prev.findIndex((c) => c.id === id);
    const next = prev.filter((c) => c.id !== id);
    if (next.length === prev.length) return;
    setConversationList(next);
    setConversationId((cur) => {
      if (cur !== id) return cur;
      if (next.length > 0) {
        const pickIdx = idx >= 0 ? Math.min(idx, next.length - 1) : 0;
        return (next[pickIdx] ?? next[0]).id;
      }
      return "";
    });
  }, []);

  const handleDeleteConversation = useCallback((id) => {
    window.__testState.deleteCalls.push(id);
  }, []);

  window.__ctl = {
    getState: () => ({
      activeTab,
      selectedProject,
      docsOpen,
      conversationIds: convListRef.current.map((c) => c.id),
      conversationId,
      deleteCalls: [...window.__testState.deleteCalls],
      flushedDrafts: [...window.__testState.flushedDrafts],
      xtermKeys: [...window.__testState.xtermKeys],
      closeBinding: getBinding("chat.tab.close"),
    }),
    setActiveTab,
    setSelectedProject,
    setDocsOpen,
    setStreaming: (id, flag) => setPanelStreamingById((prev) => ({ ...prev, [id]: flag })),
    openTab: (id, title) => {
      setConversationList((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { id, title, collapsed: false }]));
      setConversationId(id);
    },
    setAriaModalOpen,
    setJsDialogOpen,
    setNativeDialogOpen: (open) => {
      const dlg = nativeDialogRef.current;
      if (!dlg) return;
      if (open && !dlg.open) dlg.showModal();
      else if (!open && dlg.open) dlg.close();
    },
    setEscClaim: (active) => {
      if (active) {
        if (!escClaimReleaseRef.current) escClaimReleaseRef.current = acquireEscClaim();
      } else if (escClaimReleaseRef.current) {
        escClaimReleaseRef.current();
        escClaimReleaseRef.current = null;
      }
    },
    saveKeymap,
    getBinding,
  };

  const tabContextMenuRef = useRef(null);
  const historyDropdownRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  return (
    <RemoteMicProvider>
      <LocalDictationProvider>
        <div>
          <ChatTab
            hidden={activeTab !== "chat"}
            session={{ user_id: "u1", access_token: "", server_base_url: "" }}
            coreApi={coreApi}
            historyDropdownOpen={historyDropdownOpen}
            setHistoryDropdownOpen={setHistoryDropdownOpen}
            historyDropdownRef={historyDropdownRef}
            historyList={[]}
            conversationList={conversationList}
            conversationId={conversationId}
            selectConversation={setConversationId}
            openOrSelectConversation={(id) => setConversationId(id)}
            reorderConversationTab={() => {}}
            toggleConversationTabCollapsed={() => {}}
            closeConversationTab={closeConversationTab}
            handleDeleteConversation={handleDeleteConversation}
            handleStartConversation={() => {}}
            tabContextMenu={tabContextMenu}
            setTabContextMenu={setTabContextMenu}
            tabContextMenuRef={tabContextMenuRef}
            modelMenuRef={modelMenuRef}
            modelMenuOpen={false}
            setModelMenuOpen={() => {}}
            selectedModel="test"
            selectedModelLabel="test"
            effectiveModelOptions={[]}
            handleSelectModel={() => {}}
            updateConversationMeta={() => {}}
            panelStreamingById={panelStreamingById}
            panelUnreadById={{}}
            manualUnreadHoldById={{}}
            panelRunningTasksById={{}}
            clearPanelUnread={() => {}}
            onPanelStreamingChange={() => {}}
            onPanelError={() => {}}
            agentMenuRef={agentMenuRef}
            agentMenuOpen={false}
            setAgentMenuOpen={() => {}}
            selectedProject={selectedProject}
            setSelectedProject={setSelectedProject}
            docsOpen={docsOpen}
            setDocsOpen={setDocsOpen}
            bootRestoring={false}
            restoreError=""
          />
          {activeTab === "settings" ? <ShortcutSettings /> : null}
          {ariaModalOpen ? (
            <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 20, background: "#fff", zIndex: 100 }}>
              Standalone Modal
            </div>
          ) : null}
          {jsDialogOpen ? (
            <div className="cobrowser-jsdialog" style={{ position: "fixed", inset: 40, background: "#fff", zIndex: 100 }}>
              CoBrowser JS Safety Dialog
            </div>
          ) : null}
          <dialog ref={nativeDialogRef}>Native Dialog Modal</dialog>
        </div>
      </LocalDictationProvider>
    </RemoteMicProvider>
  );
}

createRoot(document.getElementById("root")).render(<HarnessApp />);
`,
  );

  fs.writeFileSync(
    path.join(outDir, "preload.cjs"),
    `
const { contextBridge, ipcRenderer } = require("electron");
const testPlatform = process.env.TEST_SHORTCUT_PLATFORM || process.platform;
contextBridge.exposeInMainWorld("flopsCore", {
  platform: testPlatform,
  getKeymap: () => ipcRenderer.invoke("core:settings:getKeymap"),
  setKeymap: (payload) => ipcRenderer.invoke("core:settings:setKeymap", payload),
  getLayoutPreferences: async () => ({ ok: true, preferences: {} }),
  setLayoutPreferences: async () => ({ ok: true }),
  windowClose: () => ipcRenderer.invoke("app:window:close"),
  browser: {
    onNavigationKey: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on("browser:navigation-key", fn);
      return () => ipcRenderer.removeListener("browser:navigation-key", fn);
    },
    onAudioState: () => () => {},
  },
});
`,
  );

  fs.writeFileSync(
    path.join(outDir, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>',
  );

  fs.writeFileSync(
    path.join(outDir, "electron.cjs"),
    `
const { app, BrowserWindow, WebContentsView, Menu, ipcMain } = require("electron");
const path = require("path");
const assert = require("assert/strict");

const testPlatform = process.env.TEST_SHORTCUT_PLATFORM || process.platform;
const mac = testPlatform === "darwin";

app.disableHardwareAcceleration();
app.setPath("userData", ${JSON.stringify(outDir)});

app.whenReady().then(async () => {
  const { installWindowCloseShortcut } = require(${JSON.stringify(path.join(root, "main/windowCloseShortcut.js"))});
  const { installFocusComposerKeyRelay } = require(${JSON.stringify(path.join(root, "main/pageNavigationRelay.js"))});
  const settings = require(${JSON.stringify(path.join(root, "main/settings.js"))});
  const { registerIpcHandlers } = require(${JSON.stringify(path.join(root, "main/ipcHandlers.js"))});

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: "App", submenu: [{ role: "quit" }] },
      { label: "Edit", submenu: [{ role: "copy" }, { role: "paste" }] },
      { label: "Window", submenu: [{ role: "close", accelerator: null }, { role: "minimize" }] },
    ]),
  );

  let mainWin = null;
  let mainWindowCloseCount = 0;

  installWindowCloseShortcut({
    app,
    BrowserWindow,
    getMainWindow: () => mainWin,
    platform: testPlatform,
  });

  const noop = () => {};
  registerIpcHandlers({
    app,
    ipcMain,
    settings,
    getMainWindow: () => ({
      isDestroyed: () => false,
      close: () => { mainWindowCloseCount += 1; },
    }),
    runtime: {
      requestRuntimeWithAutoStart: noop,
      requestRuntimeStatusOnly: noop,
      startCoreServiceFromUi: noop,
      restartCoreServiceFromUi: noop,
      stopCoreServiceFromUi: noop,
    },
  });

  mainWin = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: {
      preload: path.join(${JSON.stringify(outDir)}, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  mainWin.webContents.on("console-message", (_e, level, msg) => {
    if (level >= 2) console.error("[renderer:" + testPlatform + "]", msg);
  });
  let mainWinNativeCloseAttempts = 0;
  mainWin.on("close", (e) => {
    mainWinNativeCloseAttempts += 1;
    e.preventDefault();
  });

  await mainWin.loadFile(path.join(${JSON.stringify(outDir)}, "index.html"));
  mainWin.showInactive();

  const wait = (ms = 120) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => mainWin.webContents.executeJavaScript(code);
  await wait(300);

  const sendModW = async (wc = mainWin.webContents, extraMods = []) => {
    const modifiers = [mac ? "meta" : "control", ...extraMods];
    wc.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers });
    wc.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers });
    await wait(140);
  };
  const sendModKey = async (keyCode, extraMods = [], wc = mainWin.webContents) => {
    const modifiers = [mac ? "meta" : "control", ...extraMods];
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await wait(140);
  };

  // 1. Close active tab c2 -> selects right neighbor c3, does not delete, main window stays alive
  let st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1", "c2", "c3"]);
  assert.equal(st.conversationId, "c2");
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1", "c3"], "Mod+W must close active tab c2");
  assert.equal(st.conversationId, "c3", "Closing c2 must select neighbor c3");
  assert.deepEqual(st.deleteCalls, [], "Mod+W must NOT delete conversation");
  assert.equal(mainWindowCloseCount, 0, "Desktop main window must NOT receive windowClose");
  assert.equal(mainWinNativeCloseAttempts, 0, "Desktop main window must NOT close natively");
  assert.equal(mainWin.isDestroyed(), false);

  // 2. Focus inside composer input box with draft -> closes c3, flushes draft, main window stays alive
  await js("document.getElementById('composer-c3').focus()");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1"], "Mod+W inside composer must close c3");
  assert.equal(st.conversationId, "c1");
  assert.deepEqual(st.flushedDrafts, [{ id: "c3", text: "unsent draft text" }], "Closing tab must preserve/flush draft on unmount");
  assert.equal(mainWindowCloseCount, 0);

  // 3. Standalone modals & safety popups block Mod+W (neither tab nor main window closes)
  await js("window.__ctl.setStreaming('c1', true)");
  await wait(60);

  await js("window.__ctl.setAriaModalOpen(true)");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1"], "aria-modal must block closing tab");
  assert.equal(mainWindowCloseCount, 0, "aria-modal must block closing main window");
  await js("window.__ctl.setAriaModalOpen(false)");
  await wait(60);

  await js("window.__ctl.setNativeDialogOpen(true)");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1"], "native dialog:modal must block closing tab");
  assert.equal(mainWindowCloseCount, 0, "native dialog:modal must block closing main window");
  await js("window.__ctl.setNativeDialogOpen(false)");
  await wait(60);

  await js("window.__ctl.setJsDialogOpen(true)");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1"], "cobrowser-jsdialog must block closing tab");
  assert.equal(mainWindowCloseCount, 0);
  await js("window.__ctl.setJsDialogOpen(false)");
  await wait(60);

  await js("window.__ctl.setEscClaim(true)");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c1"], "EscClaim overlay must block closing tab");
  assert.equal(mainWindowCloseCount, 0);
  await js("window.__ctl.setEscClaim(false)");
  await wait(60);

  // 4. Generating (streaming) + LAST tab -> closes c1, lands on welcome (empty), main window stays alive
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, [], "Mod+W must close generating last tab");
  assert.equal(st.conversationId, "", "Closing last tab lands on welcome page");
  assert.deepEqual(st.deleteCalls, []);
  assert.equal(mainWindowCloseCount, 0, "Closing last tab must keep main window alive");

  // 4b. Empty welcome page on Chat surface -> Mod+W still keeps main window alive
  await sendModW();
  assert.equal(mainWindowCloseCount, 0, "Empty welcome page on Chat surface must not close main window");

  // 5. CoCoder .xterm terminal handling
  await js("window.__ctl.openTab('c4', '终端对话')");
  await wait(60);
  await js("document.getElementById('xterm-c4').focus()");
  await wait(60);
  if (!mac) {
    await sendModW();
    st = await js("window.__ctl.getState()");
    assert.deepEqual(st.conversationIds, ["c4"], "Windows Ctrl+W in xterm must yield to terminal");
    assert.equal(mainWindowCloseCount, 0, "Windows Ctrl+W in xterm must not close main window");
    assert.ok(st.xtermKeys.some((k) => k.key.toLowerCase() === "w" && k.ctrlKey), "xterm must receive Ctrl+W");
    await js("document.getElementById('xterm-c4').blur()");
    await wait(60);
    await sendModW();
    st = await js("window.__ctl.getState()");
    assert.deepEqual(st.conversationIds, []);
  } else {
    mainWin.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: ["control"] });
    mainWin.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: ["control"] });
    await wait(120);
    st = await js("window.__ctl.getState()");
    assert.deepEqual(st.conversationIds, ["c4"], "macOS Ctrl+W in xterm must not close tab");
    await sendModW();
    st = await js("window.__ctl.getState()");
    assert.deepEqual(st.conversationIds, [], "macOS Cmd+W closes tab");
  }
  assert.equal(mainWindowCloseCount, 0);

  // 6. Embedded CoBrowser WebContentsView focus: fullscreen blocks, normal page relays and closes active tab
  await js("window.__ctl.openTab('c5', '浏览器对话')");
  await wait(60);
  const cobrowserView = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
  mainWin.contentView.addChildView(cobrowserView);
  cobrowserView.setBounds({ x: 0, y: 0, width: 300, height: 300 });
  await cobrowserView.webContents.loadURL("data:text/html,<h1>CoBrowser</h1>");
  let htmlFullscreen = true;
  installFocusComposerKeyRelay(cobrowserView.webContents, () => mainWin.webContents, {
    platform: testPlatform,
    shouldRelay: () => !htmlFullscreen,
  });
  await sendModW(cobrowserView.webContents);
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c5"], "HTML fullscreen must block relaying Mod+W to close chat tab");
  assert.equal(mainWindowCloseCount, 0);

  htmlFullscreen = false;
  await sendModW(cobrowserView.webContents);
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, [], "Normal CoBrowser page focus must relay Mod+W and close active chat tab");
  assert.equal(mainWindowCloseCount, 0);
  mainWin.contentView.removeChildView(cobrowserView);
  cobrowserView.webContents.close();

  // 7. Non-conversation pages preserve existing window-close behavior and NEVER close background tab
  await js("window.__ctl.openTab('c6', '后台保护对话')");
  await wait(60);

  await js("window.__ctl.setActiveTab('settings')");
  await wait(120);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c6"], "Settings Mod+W must not close background chat tab");
  assert.equal(mainWindowCloseCount, 1, "Settings page preserves existing windowClose behavior");

  await js("window.__ctl.setActiveTab('chat'); window.__ctl.setSelectedProject({ id: 'p1', name: 'Project 1' });");
  await wait(100);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c6"], "Project workspace Mod+W must not close background chat tab");
  assert.equal(mainWindowCloseCount, 2, "Project workspace preserves existing windowClose behavior");

  await js("window.__ctl.setSelectedProject(null); window.__ctl.setDocsOpen(true);");
  await wait(100);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c6"], "Docs workspace Mod+W must not close background chat tab");
  assert.equal(mainWindowCloseCount, 3, "Docs workspace preserves existing windowClose behavior");

  // 8. Independent secondary BrowserWindow closes itself on Mod+W while main window stays alive
  const secWin = new BrowserWindow({ show: false, width: 400, height: 300 });
  let secClosed = false;
  secWin.on("closed", () => { secClosed = true; });
  await secWin.loadURL("data:text/html,<h1>Password Panel</h1>");
  secWin.showInactive();
  await wait(100);
  await sendModW(secWin.webContents);
  await wait(150);
  assert.equal(secClosed, true, "Secondary BrowserWindow must still close on Mod+W");
  assert.equal(mainWin.isDestroyed(), false);
  assert.equal(mainWinNativeCloseAttempts, 0);

  // 9. Key conflicts, ShortcutSettings recording, and rebinding
  await js("window.__ctl.setDocsOpen(false); window.__ctl.setActiveTab('settings');");
  await wait(150);
  const settingsOrderOk = await js(\`(() => {
    const titles = Array.from(document.querySelectorAll(".settings-row > span")).map((el) => el.textContent.trim());
    const i1 = titles.indexOf("折叠当前对话 tab");
    const i2 = titles.indexOf("展开当前对话 tab");
    const i3 = titles.indexOf("关闭当前对话 tab");
    return i1 >= 0 && i2 === i1 + 1 && i3 === i2 + 1;
  })()\`);
  assert.equal(settingsOrderOk, true, "关闭当前对话 tab must be grouped right after 折叠/展开 in Settings");

  await js(\`Array.from(document.querySelectorAll("button")).find(b => b.textContent === "修改").click()\`);
  await wait(80);
  await sendModW();
  const conflictWarning = await js(\`document.body.innerText.includes("已被「关闭当前对话 tab」占用")\`);
  const reservedError = await js(\`document.body.innerText.includes("系统保留键不可使用")\`);
  assert.equal(conflictWarning, true, "Recording Mod+W on another action must show conflict warning with chat.tab.close");
  assert.equal(reservedError, false, "Mod+W must no longer be rejected as system reserved");
  assert.equal(mainWindowCloseCount, 3, "Recording Mod+W must NOT trigger windowClose");
  await js(\`Array.from(document.querySelectorAll("button")).find(b => b.textContent === "取消").click()\`);
  await wait(60);

  // Rebind chat.tab.close to Mod+Shift+J -> closes c6 on Mod+Shift+J, and restores Mod+W windowClose fallback
  await js(\`window.__ctl.saveKeymap({ "chat.tab.close": "Mod+Shift+J" })\`);
  await wait(100);
  await js("window.__ctl.setActiveTab('chat')");
  await wait(100);
  await sendModKey("J", ["shift"]);
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, [], "Rebound Mod+Shift+J must close active tab c6");
  assert.equal(mainWindowCloseCount, 3);

  await js("window.__ctl.openTab('c7', '改键后对话')");
  await wait(60);
  await sendModW();
  st = await js("window.__ctl.getState()");
  assert.deepEqual(st.conversationIds, ["c7"], "Mod+W must not close tab after rebinding chat.tab.close");
  assert.equal(mainWindowCloseCount, 4, "Mod+W restores windowClose fallback after rebinding chat.tab.close");

  await js("window.__ctl.saveKeymap({})");
  await wait(80);
  st = await js("window.__ctl.getState()");
  assert.equal(st.closeBinding, "Mod+W");

  console.log("PASS [" + testPlatform + "]: close active tab, last tab, composer draft, streaming, modals/safety dialogs, xterm, CoBrowser view, non-chat pages, secondary BrowserWindow, conflicts & rebind");
  app.exit(0);
}).catch((err) => {
  console.error("FAIL [" + testPlatform + "]:", err);
  app.exit(1);
});
`,
  );

  return stubDir;
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-close-tab-shortcut-"));
const stubDir = buildHarness(out);
const baseResolve = require("../config/webpack.config.js").resolve || {};

require("webpack")(
  {
    mode: "development",
    entry: path.join(out, "entry.jsx"),
    output: { path: out, filename: "bundle.js" },
    resolve: {
      ...baseResolve,
      modules: [path.join(root, "node_modules")],
      alias: {
        ...(baseResolve.alias || {}),
        [path.join(root, "src/components/ChatConversationPanel.jsx")]: path.join(stubDir, "ChatConversationPanel.jsx"),
        [path.join(root, "src/components/ProjectWorkspace.jsx")]: path.join(stubDir, "ProjectWorkspace.jsx"),
        [path.join(root, "src/components/ProjectChatDock.jsx")]: path.join(stubDir, "ProjectChatDock.jsx"),
        [path.join(root, "src/components/DocsWorkspace.jsx")]: path.join(stubDir, "DocsWorkspace.jsx"),
      },
    },
    resolveLoader: { modules: [path.join(root, "node_modules")] },
    module: {
      rules: [
        { test: /\.(png|jpe?g|gif|webp|svg|woff2?|ttf)$/i, type: "asset/resource" },
        {
          test: /\.[cm]?jsx?$/,
          exclude: /node_modules/,
          use: {
            loader: "babel-loader",
            options: { presets: [[require.resolve("@babel/preset-react"), { runtime: "automatic" }]] },
          },
        },
        { test: /\.css$/, use: ["style-loader", "css-loader"] },
      ],
    },
    devtool: false,
  },
  (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error || stats.toString());
      process.exitCode = 1;
      return;
    }
    for (const platform of ["darwin", "win32"]) {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-close-tab-${platform}-`));
      const env = { ...process.env, TEST_SHORTCUT_PLATFORM: platform };
      delete env.ELECTRON_RUN_AS_NODE;
      const run = spawnSync(
        require("electron"),
        [path.join(out, "electron.cjs"), `--user-data-dir=${profileDir}`],
        { env, stdio: "inherit" },
      );
      if ((run.status ?? 1) !== 0) {
        process.exitCode = run.status ?? 1;
        return;
      }
    }
    process.exitCode = 0;
  },
);

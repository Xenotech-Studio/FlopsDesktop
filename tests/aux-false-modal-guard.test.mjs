import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createCobrowserPointerTabDragController } from "../src/lib/cobrowserPointerTabDrag.mjs";
import {
  FLOWDOC_CROSS_WINDOW_UNDO_NOTICE,
  FLOWDOC_CROSS_WINDOW_UNDO_UNSYNCED_NOTICE,
  applyCowriterDocHandoffBeforeMount,
  checkCowriterCloseSafety,
  consumeDocSessionUndoResetNotice,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  formatFlowtaskBlockerMessage,
  inspectAuxSlotPreBlurGuard,
  inspectCowriterBlockingState,
  inspectFlowtaskEditingState,
} from "../src/lib/auxWorkspaceHandoff.js";
import {
  __resetDocSessionPool,
  acquireDocSession,
  makeDocSessionKey,
  peekDocSessionUndoResetNotice,
  recordDocSessionUndoState,
} from "../src/flowdoc/cowriterDocSession.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const babel = require("@babel/core");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");

function compileComponent(relPath, customRequire) {
  const full = path.join(ROOT, relPath);
  const src = fs.readFileSync(full, "utf8");
  const { code } = babel.transformSync(src, {
    filename: full,
    configFile: false,
    babelrc: false,
    presets: [
      ["@babel/preset-env", { modules: "commonjs", targets: { node: "current" } }],
      ["@babel/preset-react", { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  const fakeReq = (id) => {
    const overridden = customRequire?.(id);
    if (overridden !== undefined) return overridden;
    if (id.endsWith(".css")) return {};
    if (id === "lucide-react") return new Proxy({}, { get: () => () => null });
    return require(id);
  };
  new Function("require", "module", "exports", code)(fakeReq, mod, mod.exports);
  return mod.exports;
}

const noop = () => {};
const commonComponentMocks = (id) => {
  if (id === "react") return React;
  if (id === "react-dom") return { createPortal: (node) => node };
  if (id.endsWith(".css")) return {};
  if (id.includes("escClaimRegistry")) {
    return { useEscClaim: noop, hasVisibleAriaModal: () => false, acquireEscClaim: () => noop };
  }
  if (id.includes("backdropDismiss")) return { backdropDismiss: () => ({}) };
  if (id.includes("useUserProjects")) {
    return { useUserProjects: () => ({ projects: [{ id: "proj-1", name: "Roadmap" }], loading: false, error: null }) };
  }
  if (id.includes("useTreeReveal")) {
    return { useTreeReveal: () => ({ revealFlashId: null, cancelReveal: noop }) };
  }
  if (id === "@flops/overlay-events") {
    return { useOverlayClose: noop, useOverlayEvents: noop, isOverlayEvent: () => false };
  }
  if (id.includes("cowriterFlowDocTreeModel")) {
    return compileComponent("src/components/cowriterFlowDocTreeModel.js", () => undefined);
  }
  if (id.startsWith("./") || id.startsWith("../")) {
    return new Proxy(() => null, {
      get: (_t, prop) => {
        if (prop === "__esModule") return true;
        if (prop === "default") return () => null;
        return () => null;
      },
    });
  }
  return undefined;
};

const { default: CowriterFlowDocTreeSidebar } = compileComponent(
  "src/components/CowriterFlowDocTreeSidebar.jsx",
  commonComponentMocks,
);
const { default: CoplannerProjectTreeSidebar } = compileComponent(
  "src/components/CoplannerProjectTreeSidebar.jsx",
  commonComponentMocks,
);

function createPointerDragHarness() {
  const ipcHandlers = new Map();
  const createdAuxWindows = [];
  const mainFrame = { id: 1 };
  const fakeMainWc = {
    id: 101,
    mainFrame,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    send: noop,
  };
  const fakeMainWin = {
    id: 1,
    webContents: fakeMainWc,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    focus: noop,
    show: noop,
  };

  class FakeAuxBW {
    constructor(opts) {
      this.id = 400 + createdAuxWindows.length + 1;
      this._bounds = { x: opts?.x ?? 1260, y: opts?.y ?? 120, width: opts?.width ?? 920, height: opts?.height ?? 660 };
      this._destroyed = false;
      this.contentView = { children: [], removeChildView() {} };
      this.webContents = {
        id: this.id + 1000,
        mainFrame: { id: this.id },
        isDestroyed: () => this._destroyed,
        getZoomFactor: () => 1,
        setZoomFactor: noop,
        setWindowOpenHandler: noop,
        setVisualZoomLevelLimits: () => Promise.resolve(),
        getURL: () => "",
        send: noop,
        on: noop,
        once: noop,
      };
      createdAuxWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isMinimized() { return false; }
    isVisible() { return true; }
    isFocused() { return true; }
    setBounds(b) { this._bounds = { ...this._bounds, ...b }; }
    getBounds() { return { ...this._bounds }; }
    getContentBounds() { return { ...this._bounds }; }
    setOpacity() {}
    show() {}
    showInactive() {}
    focus() {}
    on() {}
    once() {}
    removeAllListeners() {}
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    close() { this._destroyed = true; }
    destroy() { this._destroyed = true; }
  }

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    platform: process.platform,
    appRoot: ROOT,
    BrowserWindow: FakeAuxBW,
    getMainWindow: () => fakeMainWin,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }],
    },
    usePayloadScreenPoint: true,
    useStaticAuxShell: false,
    isPointOccludedByExternalApp: () => false,
    dragPreview: {
      warm() {},
      show() { return true; },
      move() { return true; },
      hide() { return true; },
      destroy() {},
      isVisible: () => false,
      getCurrentDragId: () => "",
      getCurrentMode: () => "none",
    },
  });
  mgr.registerIpcHandlers({ handle: (ch, fn) => ipcHandlers.set(ch, fn), on() {} });

  const mainEv = { sender: fakeMainWc, senderFrame: mainFrame };
  const auxApi = {
    ptrDragStart: async (payload) => ipcHandlers.get("aux:ptr-drag-start")(mainEv, payload),
    ptrDragMove: async (payload) => ipcHandlers.get("aux:ptr-drag-move")(mainEv, payload),
    ptrDragEnd: async (payload) => ipcHandlers.get("aux:ptr-drag-end")(mainEv, payload),
    ptrDragCancel: async (dragId, reason) => ipcHandlers.get("aux:ptr-drag-cancel")(mainEv, { dragId, reason }),
    getGlobalSnapshot: () => ipcHandlers.get("aux:get-state")(mainEv)?.state || { placements: {} },
  };

  return { mgr, auxApi, createdAuxWindows, ipcHandlers };
}

async function runRealPointerTearOff({ win, tabEl, targetEl, auxApi, buildStartPayload }) {
  const blockedNotices = [];
  const dropBlockedResults = [];
  const ctrl = createCobrowserPointerTabDragController({
    getAuxApi: () => auxApi,
    onBlocked: (msg) => blockedNotices.push(msg),
    win,
  });

  const started = ctrl.begin(
    { button: 0, pointerId: 11, clientX: 120, clientY: 24, target: targetEl, currentTarget: tabEl },
    {
      captureEl: tabEl,
      getSourceTabStripRect: () => ({ x: 0, y: 0, width: 520, height: 42 }),
      getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 760 }),
      getPreviewSize: () => ({ width: 560, height: 760 }),
      buildStartPayload,
      onDropBlocked: (res) => dropBlockedResults.push(res),
    },
  );
  assert.equal(started, true, "pointer drag must start on tab");

  const mkMove = (clientX, clientY, screenX, screenY) => {
    const ev = new win.Event("pointermove", { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      pointerId: { value: 11 },
      clientX: { value: clientX },
      clientY: { value: clientY },
      screenX: { value: screenX },
      screenY: { value: screenY },
      buttons: { value: 1 },
    });
    return ev;
  };
  const mkUp = (clientX, clientY, screenX, screenY) => {
    const ev = new win.Event("pointerup", { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      pointerId: { value: 11 },
      clientX: { value: clientX },
      clientY: { value: clientY },
      screenX: { value: screenX },
      screenY: { value: screenY },
    });
    return ev;
  };

  win.dispatchEvent(mkMove(150, 32, 150, 32));
  await new Promise((r) => setTimeout(r, 25));
  win.dispatchEvent(mkMove(1380, 340, 1380, 340));
  await new Promise((r) => setTimeout(r, 25));
  win.dispatchEvent(mkUp(1380, 340, 1380, 340));
  await new Promise((r) => setTimeout(r, 40));

  return { blockedNotices, dropBlockedResults };
}

test("Real CowriterFlowDocTreeSidebar (closed & open) + real pointer tear-off: idle empty/normal FlowDoc succeeds with ZERO false modal block", async () => {
  for (const sidebarOpen of [false, true]) {
    const treeHtml = renderToStaticMarkup(
      React.createElement(CowriterFlowDocTreeSidebar, {
        open: sidebarOpen,
        onClose: noop,
        treeManager: null,
        activeDocId: "doc-idle-1",
        openDocIds: ["doc-idle-1"],
        onOpenDocument: noop,
      }),
    );

    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="cowriter-shell" class="cowriter-doc-pane-shell">
        <div class="cowriter-doc-pane">
          ${treeHtml}
          <div class="cowriter-doc-floating-bar">
            <div id="doc-tab" class="cowriter-doc-tab-segment" data-cowriter-doc-tab="doc-idle-1">
              <button id="doc-tab-main" type="button" role="tab"><span>空白文档</span></button>
            </div>
          </div>
          <div class="cowriter-doc-pane-stack">
            <div class="cowriter-doc-session-layer" role="tabpanel">
              <div class="cowriter-rich-editor-wrap">
                <div id="slate-editor" data-slate-editor="true" contenteditable="true">普通文档正文</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`, { url: "http://localhost/" });

    const { window: win } = dom;
    const doc = win.document;
    globalThis.document = doc;
    globalThis.window = win;

    const shell = doc.getElementById("cowriter-shell");
    const tabEl = doc.getElementById("doc-tab");
    const targetEl = doc.getElementById("doc-tab-main");
    const slate = doc.getElementById("slate-editor");
    slate.focus();

    for (const el of [tabEl, targetEl, shell]) {
      el.getBoundingClientRect = () => ({ left: 80, top: 10, width: 140, height: 32, right: 220, bottom: 42 });
      el.setPointerCapture = noop;
      el.hasPointerCapture = () => false;
      el.releasePointerCapture = noop;
    }

    const treePanel = shell.querySelector("#cowriter-flowdoc-tree-panel");
    assert.ok(treePanel, "real CowriterFlowDocTreeSidebar must be mounted inside shell");
    assert.equal(treePanel.getAttribute("role"), "dialog");
    assert.equal(treePanel.getAttribute("aria-hidden"), sidebarOpen ? "false" : "true");

    const handoff = extractCowriterDocHandoff("doc-idle-1", "conv-1", shell, {
      docKind: "rich",
      title: "空白文档",
      isActiveDoc: true,
    });
    assert.equal(handoff.ok, true, `idle FlowDoc (sidebarOpen=${sidebarOpen}) must NOT be falsely blocked`);

    const closeCheck = await checkCowriterCloseSafety("doc-idle-1", "conv-1", shell, { isActiveDoc: true });
    assert.equal(closeCheck.ok, true, `idle FlowDoc close safety (sidebarOpen=${sidebarOpen}) must pass`);

    const { auxApi } = createPointerDragHarness();
    const { blockedNotices } = await runRealPointerTearOff({
      win,
      tabEl,
      targetEl,
      auxApi,
      buildStartPayload: () => {
        const ext = extractCowriterDocHandoff("doc-idle-1", "conv-1", shell, {
          docKind: "rich",
          title: "空白文档",
          isActiveDoc: true,
        });
        return {
          kind: "cowriter",
          itemId: "doc-idle-1",
          ownerConversationId: "conv-1",
          title: "空白文档",
          meta: { docKind: "rich" },
          handoffState: ext.ok ? ext.handoff : null,
          canLosslessTransfer: ext.ok,
          blockedCode: ext.ok ? "" : ext.reason,
          blockedReason: ext.ok ? "" : ext.userMessage,
        };
      },
    });
    assert.equal(blockedNotices.length, 0, `real FlowDoc drag-out (sidebarOpen=${sidebarOpen}) must NOT emit blocked notice`);
    const snap = auxApi.getGlobalSnapshot();
    assert.ok(snap.placements["cowriter:conv-1::doc-idle-1"], "FlowDoc item must be placed into aux window");
  }
});

test("Real CoplannerProjectTreeSidebar (closed & open) + real pointer tear-off: idle FlowTask succeeds with ZERO false modal block", async () => {
  for (const sidebarOpen of [false, true]) {
    const treeHtml = renderToStaticMarkup(
      React.createElement(CoplannerProjectTreeSidebar, {
        open: sidebarOpen,
        onClose: noop,
        panelId: "coplanner-project-tree-panel",
        selectedProjectId: "proj-1",
        openProjectIds: ["proj-1"],
        onSelectProject: noop,
      }),
    );

    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="coplanner-shell" class="cowriter-doc-pane-shell">
        <aside id="coplanner-pane" class="cowriter-doc-pane">
          ${treeHtml}
          <div class="cowriter-doc-floating-bar">
            <div id="proj-tab" class="cowriter-doc-tab-segment">
              <button id="proj-tab-main" type="button" role="tab"><span>Roadmap</span></button>
            </div>
          </div>
          <div class="coplanner-graph-host">
            <div class="react-flow__node selected" data-id="task-42"></div>
          </div>
        </aside>
        <div id="detail-slot" class="coplanner-detail-slot">
          <div class="et-display">静态展示中的任务描述</div>
        </div>
      </div>
    </body></html>`, { url: "http://localhost/" });

    const { window: win } = dom;
    const doc = win.document;
    globalThis.document = doc;
    globalThis.window = win;

    const paneEl = doc.getElementById("coplanner-pane");
    const detailSlot = doc.getElementById("detail-slot");
    const tabEl = doc.getElementById("proj-tab");
    const targetEl = doc.getElementById("proj-tab-main");

    for (const el of [tabEl, targetEl, paneEl]) {
      el.getBoundingClientRect = () => ({ left: 80, top: 10, width: 140, height: 32, right: 220, bottom: 42 });
      el.setPointerCapture = noop;
      el.hasPointerCapture = () => false;
      el.releasePointerCapture = noop;
    }

    const treePanel = paneEl.querySelector("#coplanner-project-tree-panel");
    assert.ok(treePanel, "real CoplannerProjectTreeSidebar must be mounted inside pane");
    assert.equal(treePanel.getAttribute("role"), "dialog");

    const st = inspectFlowtaskEditingState(paneEl, { extraContainers: [detailSlot] });
    assert.equal(st.editing, false, `idle FlowTask (sidebarOpen=${sidebarOpen}) must NOT report editing=true`);

    const { auxApi } = createPointerDragHarness();
    const { blockedNotices } = await runRealPointerTearOff({
      win,
      tabEl,
      targetEl,
      auxApi,
      buildStartPayload: () => {
        const ext = extractFlowtaskHandoff(paneEl, {
          projectId: "proj-1",
          title: "Roadmap",
          extraContainers: [detailSlot],
          isActiveProject: true,
        });
        return {
          kind: "coplanner",
          itemId: "proj-1",
          ownerConversationId: "conv-1",
          title: "Roadmap",
          meta: { projectId: "proj-1", editing: !ext.ok },
          handoffState: ext.ok ? ext.handoff : null,
          canLosslessTransfer: ext.ok,
          blockedCode: ext.ok ? "" : ext.reason,
          blockedReason: ext.ok ? "" : ext.userMessage,
        };
      },
    });
    assert.equal(blockedNotices.length, 0, `idle FlowTask drag-out (sidebarOpen=${sidebarOpen}) must NOT show blocked notice`);
    const snap = auxApi.getGlobalSnapshot();
    assert.ok(snap.placements["coplanner:conv-1::proj-1"], "FlowTask project must be placed into aux window");
  }
});

test("FlowDoc real uncommitted edit overlays (portaled & in-pane) block with actionable copy, clear immediately after closing, and ignore hidden/inactive/read-only overlays", async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="cowriter-shell">
      <div class="cowriter-doc-pane-stack">
        <div id="hidden-tab" class="cowriter-doc-session-layer" hidden>
          <div class="paper-pdf-menu-dialog" role="dialog" aria-modal="true"></div>
        </div>
        <div id="active-tab" class="cowriter-doc-session-layer"></div>
      </div>
    </div>
  </body></html>`, { url: "http://localhost/" });
  const doc = dom.window.document;
  globalThis.document = doc;
  globalThis.window = dom.window;

  const shell = doc.getElementById("cowriter-shell");
  const activeTab = doc.getElementById("active-tab");

  // 1) Hidden dialog inside inactive [hidden] tab layer MUST NOT block
  assert.equal(extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true }).ok, true);

  // 2) Portaled VisualEditPanel blocks with actionable message naming 可视化代码编辑面板
  const visual = doc.createElement("div");
  visual.className = "flowdoc-visual-panel";
  visual.setAttribute("role", "dialog");
  visual.setAttribute("aria-modal", "true");
  visual.setAttribute("aria-label", "编辑可视化代码");
  visual.setAttribute("data-aux-modal-kind", "visual_edit");
  visual.setAttribute("data-aux-owner-conv", "conv-1");
  visual.setAttribute("data-aux-owner-doc", "doc-a");
  doc.body.appendChild(visual);

  const visualBlocked = extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true });
  assert.equal(visualBlocked.ok, false);
  assert.equal(visualBlocked.reason, "cowriter_active_modal_blocked");
  assert.match(visualBlocked.userMessage, /可视化代码编辑面板/);
  assert.match(visualBlocked.userMessage, /保存或关闭/);

  // Close safety also blocks with close-specific action verb
  const visualClose = await checkCowriterCloseSafety("doc-a", "conv-1", shell, { isActiveDoc: true });
  assert.equal(visualClose.ok, false);
  assert.match(visualClose.userMessage, /可视化代码编辑面板.*关闭标签页/);

  // Dragging an INACTIVE doc tab does NOT blame active doc's portaled visual panel
  assert.equal(extractCowriterDocHandoff("doc-b", "conv-1", shell, { isActiveDoc: false }).ok, true);

  // Remove VisualEditPanel -> immediately unblocked (ZERO stale state!)
  visual.remove();
  assert.equal(extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true }).ok, true);

  // 3) Portaled EquationPopover blocks with actionable formula instructions
  const eq = doc.createElement("div");
  eq.className = "flowdoc-equation-popover";
  eq.setAttribute("data-aux-modal-kind", "equation_edit");
  eq.setAttribute("data-aux-owner-conv", "conv-1");
  eq.setAttribute("data-aux-owner-doc", "doc-a");
  doc.body.appendChild(eq);
  const eqBlocked = extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true });
  assert.equal(eqBlocked.ok, false);
  assert.match(eqBlocked.userMessage, /正在编辑公式.*确定.*Esc/);
  eq.remove();

  // 4) Portaled webpage config & Feishu sync modals block with specific names
  const wp = doc.createElement("div");
  wp.className = "cowriter-webpage-config-modal";
  wp.setAttribute("role", "dialog");
  wp.setAttribute("aria-modal", "true");
  wp.setAttribute("data-aux-modal-kind", "webpage_config");
  wp.setAttribute("data-aux-owner-conv", "conv-1");
  wp.setAttribute("data-aux-owner-doc", "doc-a");
  doc.body.appendChild(wp);
  assert.match(extractCowriterDocHandoff("doc-a", "conv-1", shell).userMessage, /配置网页/);
  wp.remove();

  const feishu = doc.createElement("div");
  feishu.className = "feishu-sync-modal";
  feishu.setAttribute("role", "dialog");
  feishu.setAttribute("aria-modal", "true");
  feishu.setAttribute("data-aux-modal-kind", "feishu_sync");
  feishu.setAttribute("data-aux-owner-conv", "conv-1");
  feishu.setAttribute("data-aux-owner-doc", "doc-a");
  doc.body.appendChild(feishu);
  assert.match(extractCowriterDocHandoff("doc-a", "conv-1", shell).userMessage, /飞书同步/);
  feishu.remove();

  // 5) Read-only AttachmentPreviewModal / PaperImagePreview portaled to body do NOT falsely claim "编辑弹窗"
  const previewModal = doc.createElement("div");
  previewModal.className = "attachment-preview-modal";
  previewModal.setAttribute("role", "dialog");
  previewModal.setAttribute("aria-modal", "true");
  doc.body.appendChild(previewModal);
  assert.equal(inspectCowriterBlockingState(shell, { isActiveDoc: true }).blocked, false);
  previewModal.remove();

  // 6) Unknown unlabeled visible dialog inside active doc tab -> blocks honestly WITHOUT pretending it is an "编辑弹窗"
  const unknownDlg = doc.createElement("div");
  unknownDlg.setAttribute("role", "dialog");
  activeTab.appendChild(unknownDlg);
  const unknownRes = extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true });
  assert.equal(unknownRes.ok, false);
  assert.match(unknownRes.userMessage, /当前文档有尚未关闭的弹窗/);
  assert.doesNotMatch(unknownRes.userMessage, /编辑弹窗/, "must NOT pretend unknown dialog is an edit modal");
  unknownDlg.remove();

  // Immediately clear after removing dialog
  assert.equal(extractCowriterDocHandoff("doc-a", "conv-1", shell, { isActiveDoc: true }).ok, true);
});

test("FlowTask real uncommitted editing (canvas node, sibling detail-slot EditableText, portaled modals, focused input) blocks with actionable copy and clears immediately", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="shell">
      <aside id="pane">
        <div id="coplanner-project-tree-panel" class="cowriter-flowdoc-tree-panel" role="dialog" aria-modal="false" aria-hidden="false">
          <input id="tree-filter" type="text" value="abc" />
        </div>
        <div class="coplanner-graph-host">
          <div id="canvas-slot"></div>
          <input id="search-box" type="search" value="query" />
          <input id="plain-input" type="text" value="draft" />
        </div>
      </aside>
      <div id="detail-slot" class="coplanner-detail-slot"></div>
    </div>
  </body></html>`, { url: "http://localhost/" });
  const doc = dom.window.document;
  globalThis.document = doc;
  globalThis.window = dom.window;

  const pane = doc.getElementById("pane");
  const detailSlot = doc.getElementById("detail-slot");
  const canvasSlot = doc.getElementById("canvas-slot");

  // Search box & input inside open tree drawer MUST NOT falsely block
  doc.getElementById("search-box").focus();
  assert.equal(inspectFlowtaskEditingState(pane, { extraContainers: [detailSlot] }).editing, false);
  doc.getElementById("tree-filter").focus();
  assert.equal(inspectFlowtaskEditingState(pane, { extraContainers: [detailSlot] }).editing, false);
  doc.getElementById("tree-filter").blur();

  // 1) Sibling detail-slot textarea.et-edit (previously MISSED by CoplannerPane!) -> caught with actionable copy
  const etEdit = doc.createElement("textarea");
  etEdit.className = "et-edit";
  etEdit.value = "未提交的任务备注";
  detailSlot.appendChild(etEdit);
  const etRes = extractFlowtaskHandoff(pane, { projectId: "p1", title: "P1", extraContainers: [detailSlot] });
  assert.equal(etRes.ok, false);
  assert.equal(etRes.blockerKind, "inspector_inline_edit");
  assert.match(etRes.userMessage, /任务详情.*保存.*Esc/);
  etEdit.remove();

  // 2) Canvas EditableNode textarea -> caught with actionable copy
  const nodeWrap = doc.createElement("div");
  nodeWrap.className = "editable-node";
  const nodeTa = doc.createElement("textarea");
  nodeTa.className = "nowheel";
  nodeWrap.appendChild(nodeTa);
  canvasSlot.appendChild(nodeWrap);
  const canvasRes = extractFlowtaskHandoff(pane, { projectId: "p1", title: "P1", extraContainers: [detailSlot] });
  assert.equal(canvasRes.ok, false);
  assert.equal(canvasRes.blockerKind, "canvas_node_edit");
  assert.match(canvasRes.userMessage, /画布.*任务标题.*Enter.*Esc/);
  nodeWrap.remove();

  // 3) Portaled periodic drop modal -> caught with specific title
  const periodic = doc.createElement("div");
  periodic.className = "flow-chart-periodic-drop-dialog";
  periodic.setAttribute("role", "dialog");
  periodic.setAttribute("aria-modal", "true");
  doc.body.appendChild(periodic);
  const periodicRes = extractFlowtaskHandoff(pane, { projectId: "p1", title: "P1", extraContainers: [detailSlot] });
  assert.equal(periodicRes.ok, false);
  assert.match(periodicRes.userMessage, /确认周期槽位/);
  periodic.remove();

  // 4) Focused regular input inside FlowTask -> caught honestly without fabricating modal name
  const plainInput = doc.getElementById("plain-input");
  plainInput.focus();
  const focusRes = extractFlowtaskHandoff(pane, { projectId: "p1", title: "P1", extraContainers: [detailSlot] });
  assert.equal(focusRes.ok, false);
  assert.equal(focusRes.blockerKind, "focused_input");
  assert.match(focusRes.userMessage, /正在输入的内容尚未提交/);
  plainInput.blur();

  // 5) After blurring / closing everything -> immediately unblocked!
  assert.equal(extractFlowtaskHandoff(pane, { projectId: "p1", title: "P1", extraContainers: [detailSlot] }).ok, true);

  // 6) Unknown fallback message does NOT pretend certainty
  const fallbackMsg = formatFlowtaskBlockerMessage({ editing: true, blockerKind: "", blockerLabel: "" }, "reclaim");
  assert.match(fallbackMsg, /可能有正在编辑的内容或未关闭的弹窗.*收回主窗口/);
});

test("Cross-modal drag lifecycle: blocked while editing -> notice shown -> close modal -> immediate retry succeeds cleanly", async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="cowriter-shell">
      <div id="doc-tab" class="cowriter-doc-tab-segment">
        <button id="doc-tab-main" type="button" role="tab"><span>Spec</span></button>
      </div>
      <div id="cowriter-flowdoc-tree-panel" class="cowriter-flowdoc-tree-panel" role="dialog" aria-modal="false" aria-hidden="true"></div>
    </div>
  </body></html>`, { url: "http://localhost/" });
  const { window: win } = dom;
  const doc = win.document;
  globalThis.document = doc;
  globalThis.window = win;

  const shell = doc.getElementById("cowriter-shell");
  const tabEl = doc.getElementById("doc-tab");
  const targetEl = doc.getElementById("doc-tab-main");
  for (const el of [tabEl, targetEl, shell]) {
    el.getBoundingClientRect = () => ({ left: 80, top: 10, width: 140, height: 32, right: 220, bottom: 42 });
    el.setPointerCapture = noop;
    el.hasPointerCapture = () => false;
    el.releasePointerCapture = noop;
  }

  const { auxApi } = createPointerDragHarness();
  const buildPayload = () => {
    const ext = extractCowriterDocHandoff("doc-life-1", "conv-1", shell, {
      docKind: "rich",
      title: "Spec",
      isActiveDoc: true,
    });
    return {
      kind: "cowriter",
      itemId: "doc-life-1",
      ownerConversationId: "conv-1",
      title: "Spec",
      meta: { docKind: "rich" },
      handoffState: ext.ok ? ext.handoff : null,
      canLosslessTransfer: ext.ok,
      blockedCode: ext.ok ? "" : ext.reason,
      blockedReason: ext.ok ? "" : ext.userMessage,
    };
  };

  // Phase 1: open real VisualEditPanel -> drag-out MUST block with actionable notice
  const visual = doc.createElement("div");
  visual.className = "flowdoc-visual-panel";
  visual.setAttribute("role", "dialog");
  visual.setAttribute("aria-modal", "true");
  visual.setAttribute("data-aux-modal-kind", "visual_edit");
  visual.setAttribute("data-aux-owner-conv", "conv-1");
  visual.setAttribute("data-aux-owner-doc", "doc-life-1");
  doc.body.appendChild(visual);

  const attempt1 = await runRealPointerTearOff({ win, tabEl, targetEl, auxApi, buildStartPayload: buildPayload });
  assert.equal(attempt1.blockedNotices.length, 1);
  assert.match(attempt1.blockedNotices[0], /可视化代码编辑面板/);
  assert.equal(attempt1.dropBlockedResults[0]?.reason, "cowriter_active_modal_blocked");
  assert.equal(Boolean(auxApi.getGlobalSnapshot().placements["cowriter:conv-1::doc-life-1"]), false);

  // Phase 2: close VisualEditPanel -> immediate retry MUST succeed without any stale state
  visual.remove();
  const attempt2 = await runRealPointerTearOff({ win, tabEl, targetEl, auxApi, buildStartPayload: buildPayload });
  assert.equal(attempt2.blockedNotices.length, 0);
  assert.ok(auxApi.getGlobalSnapshot().placements["cowriter:conv-1::doc-life-1"], "retry after modal close must succeed");
});

test("Review regressions: strict cross-conversation/project portal ownership, inactive project modal protection, FlowTask detail modals, FlowDoc title/FlowBase/Paper/ImageCrop/TreeDelete/IME", () => {
  // 1) Cross-conversation portal isolation + multi-project EditProjectModal ownership (Review #1a, #1b, #1c, #1d)
  {
    const dom = new JSDOM(`<!doctype html><html><head><style>
      .chat-panel-layer { visibility: hidden; }
      .chat-panel-layer.is-active { visibility: visible; }
    </style></head><body>
      <div id="conv-A-layer" class="chat-panel-layer" inert aria-hidden="true" data-aux-owner-conv="conv-A">
        <div id="conv-A-cowriter" data-aux-owner-conv="conv-A"></div>
      </div>
      <div id="conv-B-layer" class="chat-panel-layer is-active" data-aux-owner-conv="conv-B">
        <div id="conv-B-cowriter" data-aux-owner-conv="conv-B">
          <div class="cowriter-doc-session-layer" data-aux-owner-conv="conv-B" data-aux-owner-doc="doc-B"></div>
        </div>
        <div id="conv-B-coplanner">
          <aside id="conv-B-pane" data-aux-owner-conv="conv-B" data-aux-active-project="proj-1">
            <div class="ftc-root" data-aux-owner-conv="conv-B" data-aux-owner-project="proj-2">
              <div class="modal-overlay"><div class="modal-content edit-project-modal" role="dialog" aria-modal="true"></div></div>
            </div>
          </aside>
          <div id="conv-B-detail-slot" data-aux-owner-conv="conv-B" data-aux-owner-project="proj-1"></div>
        </div>
      </div>
      <!-- Portals owned by conv-A (explicit attrs) -->
      <div class="flowdoc-visual-panel" role="dialog" aria-modal="true" aria-label="编辑可视化代码" data-aux-modal-kind="visual_edit" data-aux-owner-conv="conv-A" data-aux-owner-doc="doc-A"></div>
      <div class="chore-region-calendar-modal" role="dialog" aria-modal="true" aria-label="周期日历" data-aux-modal-kind="chore_calendar_modal" data-aux-owner-conv="conv-A" data-aux-owner-project="proj-A"></div>
    </body></html>`, { url: "http://localhost/" });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    const convBCowriter = dom.window.document.getElementById("conv-B-cowriter");
    const convBPane = dom.window.document.getElementById("conv-B-pane");
    const convBDetail = dom.window.document.getElementById("conv-B-detail-slot");

    // 1a: conv-B idle FlowDoc MUST NOT be blocked by conv-A's explicitly owned VisualEditPanel
    assert.equal(
      extractCowriterDocHandoff("doc-B", "conv-B", convBCowriter, { docKind: "rich", title: "Doc B", isActiveDoc: true }).ok,
      true,
    );
    // Unattributed orphan editing portal on active host MUST fail-closed conservatively (never silently drop edits!)
    const orphanFeishu = dom.window.document.createElement("div");
    orphanFeishu.className = "feishu-sync-modal";
    orphanFeishu.setAttribute("role", "dialog");
    dom.window.document.body.appendChild(orphanFeishu);
    const orphanRes = extractCowriterDocHandoff("doc-B", "conv-B", convBCowriter, { docKind: "rich", title: "Doc B", isActiveDoc: true });
    assert.equal(orphanRes.ok, false, "unattributed orphan portal on active doc must fail-closed");
    assert.equal(orphanRes.uncertainOwner, true);
    assert.match(orphanRes.userMessage, /暂无法确认归属/);
    orphanFeishu.remove();

    // 1b & 1c: conv-B proj-1 MUST NOT be blocked by conv-A's ChoreRegionCalendarModal OR proj-2's EditProjectModal
    assert.equal(
      extractFlowtaskHandoff(convBPane, {
        conversationId: "conv-B",
        projectId: "proj-1",
        title: "Proj 1",
        extraContainers: [convBDetail],
        isActiveProject: true,
      }).ok,
      true,
    );
    // Even if caller omits conversationId, it auto-infers from convBPane's data-aux-owner-conv="conv-B"!
    assert.equal(
      extractFlowtaskHandoff(convBPane, {
        projectId: "proj-A",
        title: "Proj A in conv-B",
        extraContainers: [convBDetail],
        isActiveProject: true,
      }).ok,
      true,
      "same projectId across conv-A and conv-B must not leak even when caller omits conversationId",
    );
    // 1d: Inactive proj-2 detach MUST STILL BE BLOCKED by proj-2's open EditProjectModal!
    const inactiveProj2 = extractFlowtaskHandoff(convBPane, {
      conversationId: "conv-B",
      projectId: "proj-2",
      title: "Proj 2",
      extraContainers: [convBDetail],
      isActiveProject: false,
    });
    assert.equal(inactiveProj2.ok, false);
    assert.equal(inactiveProj2.blockerKind, "edit_project_modal");
    assert.match(inactiveProj2.userMessage, /项目设置/);

    // 1e: Hidden aux FlowTask tab with explicitly owned TaskInspector EditCompletedTimeModal MUST STILL BLOCK!
    const hiddenAuxFlowtask = dom.window.document.createElement("div");
    hiddenAuxFlowtask.style.display = "none";
    hiddenAuxFlowtask.setAttribute("data-aux-owner-conv", "conv-B");
    hiddenAuxFlowtask.setAttribute("data-aux-owner-project", "proj-9");
    dom.window.document.body.appendChild(hiddenAuxFlowtask);
    const hiddenCtModal = dom.window.document.createElement("div");
    hiddenCtModal.setAttribute("data-aux-modal-kind", "task_completed_time_modal");
    hiddenCtModal.setAttribute("data-aux-owner-conv", "conv-B");
    hiddenCtModal.setAttribute("data-aux-owner-project", "proj-9");
    dom.window.document.body.appendChild(hiddenCtModal);
    const hiddenCtRes = extractFlowtaskHandoff(hiddenAuxFlowtask, {
      conversationId: "conv-B",
      projectId: "proj-9",
      isActiveProject: false,
    });
    assert.equal(hiddenCtRes.ok, false, "hidden background aux FlowTask tab MUST catch its own TaskInspector portal");
    assert.equal(hiddenCtRes.blockerKind, "task_completed_time_modal");
    hiddenCtModal.remove();
    hiddenAuxFlowtask.remove();
  }

  // 2) FlowTask ProjectSelectModal, AddProjectMemberModal, and portaled EditCompletedTimeModal / EditCreatorModal (Review #2)
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <aside id="pane" data-aux-owner-conv="conv-1" data-aux-active-project="p1">
        <div id="proj-sel" class="modal-overlay">
          <div class="modal-content">
            <div class="modal-header"><h3>移动任务到其他项目</h3></div>
            <form class="modal-form"><select><option>P2</option></select></form>
          </div>
        </div>
      </aside>
      <div id="detail-slot"></div>
    </body></html>`, { url: "http://localhost/" });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    const pane = dom.window.document.getElementById("pane");
    const detailSlot = dom.window.document.getElementById("detail-slot");

    const selRes = extractFlowtaskHandoff(pane, { conversationId: "conv-1", projectId: "p1", extraContainers: [detailSlot] });
    assert.equal(selRes.ok, false);
    assert.match(selRes.userMessage, /移动任务到其他项目/);
    dom.window.document.getElementById("proj-sel").remove();

    // AddProjectMemberModal
    const addMem = dom.window.document.createElement("div");
    addMem.className = "add-member-modal";
    addMem.innerHTML = "<h3>添加项目成员</h3>";
    pane.appendChild(addMem);
    const addMemRes = extractFlowtaskHandoff(pane, { conversationId: "conv-1", projectId: "p1", extraContainers: [detailSlot] });
    assert.equal(addMemRes.ok, false);
    assert.match(addMemRes.userMessage, /添加项目成员/);
    addMem.remove();

    // Portaled EditCompletedTimeModal (zero role, zero class)
    const ctPortal = dom.window.document.createElement("div");
    ctPortal.style.position = "fixed";
    ctPortal.style.inset = "0";
    ctPortal.innerHTML = '<div><h3>编辑完成时间</h3><input id="ct-inp" type="datetime-local" /></div>';
    dom.window.document.body.appendChild(ctPortal);
    dom.window.document.getElementById("ct-inp").focus();
    const ctRes = extractFlowtaskHandoff(pane, { conversationId: "conv-1", projectId: "p1", extraContainers: [detailSlot] });
    assert.equal(ctRes.ok, false);
    assert.equal(ctRes.blockerKind, "task_completed_time_modal");
    assert.match(ctRes.userMessage, /编辑完成时间/);
    ctPortal.remove();

    assert.equal(extractFlowtaskHandoff(pane, { conversationId: "conv-1", projectId: "p1", extraContainers: [detailSlot] }).ok, true);
  }

  // 3) FlowDoc EditableTitle, Paper retranslate confirm, ImageCropOverlay, FlowBase FieldDialog + cell edit (but NOT idle checkbox!), TreeDeleteDialog, IME (Review #3a)
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="cowriter-shell" data-aux-owner-conv="conv-1">
        <div id="layer" class="cowriter-doc-session-layer" data-aux-owner-conv="conv-1" data-aux-owner-doc="doc-1">
          <div class="doc-title-container">
            <h1 id="doc-title" class="doc-title-display" contenteditable="true" data-editable-title-editing="true">标题</h1>
          </div>
          <div id="rich-toolbar" class="toolbar" style="position:fixed"><select class="toolbar-select"><option>正文</option></select></div>
          <div class="flowbase-view">
            <select id="fb-filter-select"><option>按状态</option></select>
            <table><tr><td><input id="cb" type="checkbox" /></td><td id="cell-td">静态文本</td></tr></table>
          </div>
        </div>
      </div>
    </body></html>`, { url: "http://localhost/" });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    const shell = dom.window.document.getElementById("cowriter-shell");
    const layer = dom.window.document.getElementById("layer");
    const titleEl = dom.window.document.getElementById("doc-title");

    // Rich-text floating .toolbar (position:fixed + <select>) MUST NOT be misclassified as FlowBase dialog!
    const richOnlyDom = new JSDOM(`<!doctype html><html><body>
      <div id="rich-shell" data-aux-owner-conv="conv-1">
        <div class="cowriter-doc-session-layer" data-aux-owner-conv="conv-1" data-aux-owner-doc="doc-rich">
          <div class="toolbar" style="position:fixed"><select class="toolbar-select"><option>H1</option></select></div>
        </div>
      </div>
    </body></html>`, { url: "http://localhost/" });
    assert.equal(
      extractCowriterDocHandoff("doc-rich", "conv-1", richOnlyDom.window.document.getElementById("rich-shell"), { docKind: "rich", isActiveDoc: true }).ok,
      true,
      "rich-text floating .toolbar must NEVER be misclassified as FlowBase dialog",
    );

    // Idle FlowBase (.flowbase-view) with checkbox & focused filter <select> MUST NOT false-block
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "", isActiveDoc: true }).ok, true);
    dom.window.document.getElementById("fb-filter-select").focus();
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "flowbase", isActiveDoc: true }).ok, true);
    dom.window.document.getElementById("fb-filter-select").blur();

    // EditableTitle idle focus (not dirty) MUST NOT false-block; dirty / saving MUST block!
    titleEl.focus();
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).ok, true);
    titleEl.setAttribute("data-editable-title-dirty", "true");
    const titleEditRes = extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true });
    assert.equal(titleEditRes.ok, false);
    assert.match(titleEditRes.userMessage, /文档标题/);
    titleEl.removeAttribute("data-editable-title-dirty");
    titleEl.blur();

    titleEl.setAttribute("data-editable-title-saving", "true");
    const titleSavingRes = extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true });
    assert.equal(titleSavingRes.ok, false);
    assert.match(titleSavingRes.userMessage, /正在保存/);
    titleEl.removeAttribute("data-editable-title-saving");

    // FlowBase inline cell contenteditable caught even when docKind="" (via .flowbase-view)!
    const cellTd = dom.window.document.getElementById("cell-td");
    cellTd.innerHTML = '<span contenteditable="true" data-aux-flowbase-inline-edit="true">editing cell</span>';
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "", isActiveDoc: true }).ok, false);
    cellTd.innerHTML = "静态文本";

    // FlowBase FieldDialog (explicit data-aux-modal-kind)
    const fbOverlay = dom.window.document.createElement("div");
    fbOverlay.style.position = "fixed";
    fbOverlay.innerHTML = '<div data-aux-modal-kind="flowbase_field_dialog"><div><span>编辑字段</span></div><input value="成本" /><textarea>SUM(A)</textarea></div>';
    layer.appendChild(fbOverlay);
    const fbDlgRes = extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "", isActiveDoc: true });
    assert.equal(fbDlgRes.ok, false);
    assert.match(fbDlgRes.userMessage, /编辑字段/);
    fbOverlay.remove();

    // Paper retranslate confirm dialog
    const paperDlg = dom.window.document.createElement("div");
    paperDlg.className = "paper-html-translate-confirm-dialog";
    paperDlg.setAttribute("data-aux-modal-kind", "paper_retranslate_confirm");
    paperDlg.innerHTML = '<div class="paper-html-translate-confirm-title">重新翻译</div>';
    layer.appendChild(paperDlg);
    assert.match(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "paper", isActiveDoc: true }).userMessage, /重新翻译/);
    paperDlg.remove();

    // ImageCropOverlay
    const crop = dom.window.document.createElement("div");
    crop.className = "image-crop-overlay";
    crop.setAttribute("data-aux-modal-kind", "image_crop");
    layer.appendChild(crop);
    assert.match(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).userMessage, /图片裁剪/);
    crop.remove();

    // TreeDeleteDialog strictly scoped to data-aux-owner-doc-ids (deleting doc-99 MUST NOT block doc-1!)
    const delDlg = dom.window.document.createElement("div");
    delDlg.className = "confirm-dialog-modal fdt-delete-dialog";
    delDlg.setAttribute("role", "dialog");
    delDlg.setAttribute("aria-modal", "true");
    delDlg.setAttribute("data-aux-tree-delete-dialog", "true");
    delDlg.setAttribute("data-aux-owner-conv", "conv-1");
    delDlg.setAttribute("data-aux-owner-doc-ids", "doc-99");
    dom.window.document.body.appendChild(delDlg);
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).ok, true);
    delDlg.setAttribute("data-aux-owner-doc-ids", "doc-1,doc-99");
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).ok, false);
    assert.equal(extractCowriterDocHandoff("doc-2", "conv-2", shell, { docKind: "rich", isActiveDoc: true }).ok, true);
    delDlg.remove();

    // Feishu compress sub-dialog for doc-2 MUST NOT block doc-1
    const feishuCompress = dom.window.document.createElement("div");
    feishuCompress.className = "feishu-sync-modal feishu-sync-compress";
    feishuCompress.setAttribute("data-aux-modal-kind", "feishu_sync");
    feishuCompress.setAttribute("data-aux-owner-conv", "conv-1");
    feishuCompress.setAttribute("data-aux-owner-doc", "doc-2");
    dom.window.document.body.appendChild(feishuCompress);
    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).ok, true);
    feishuCompress.remove();

    // IME composing on outer containerRef (AuxFlowDocItemHost) is read even when inner session layer exists!
    shell.setAttribute("data-aux-ime-composing", "true");
    assert.match(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).userMessage, /输入法正在组合输入/);
    shell.removeAttribute("data-aux-ime-composing");

    assert.equal(extractCowriterDocHandoff("doc-1", "conv-1", shell, { docKind: "rich", isActiveDoc: true }).ok, true);
  }
});

test("Audit 21685e64 regressions: FlowBase Dashboard/AppInfo dirty, standalone FlowTask scoping, AddProjectMemberModal project owner, aux fallback guard, and Yjs undo boundary notice", async () => {
  // 1) FlowBase DashboardView & AppInfoPanel dirty / saving state (even without focused input!)
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="doc-shell" data-aux-owner-conv="conv-B">
        <div class="cowriter-doc-session-layer" data-aux-owner-conv="conv-B" data-aux-owner-doc="doc-B">
          <div class="flowbase-view">
            <div id="dash" data-aux-flowbase-dirty="true" data-aux-flowbase-dirty-label="仪表盘"></div>
          </div>
        </div>
      </div>
    </body></html>`, { url: "http://localhost/" });
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    const shell = dom.window.document.getElementById("doc-shell");
    const dash = dom.window.document.getElementById("dash");

    const dirtyRes = extractCowriterDocHandoff("doc-B", "conv-B", shell, { docKind: "flowbase", isActiveDoc: true });
    assert.equal(dirtyRes.ok, false);
    assert.equal(dirtyRes.blockerKind, "flowbase_dirty");
    assert.match(dirtyRes.userMessage, /仪表盘.*保存/);

    dash.setAttribute("data-aux-flowbase-saving", "true");
    const savingRes = extractCowriterDocHandoff("doc-B", "conv-B", shell, { docKind: "flowbase", isActiveDoc: true });
    assert.equal(savingRes.ok, false);
    assert.equal(savingRes.blockerKind, "flowbase_saving");
    assert.match(savingRes.userMessage, /仪表盘.*正在保存/);

    dash.removeAttribute("data-aux-flowbase-saving");
    dash.removeAttribute("data-aux-flowbase-dirty");
    assert.equal(extractCowriterDocHandoff("doc-B", "conv-B", shell, { docKind: "flowbase", isActiveDoc: true }).ok, true);

    // AppInfoPanel dirty works even when docKind=""
    dash.setAttribute("data-aux-flowbase-dirty", "true");
    dash.setAttribute("data-aux-flowbase-dirty-label", "小应用信息");
    const appDirtyRes = extractCowriterDocHandoff("doc-B", "conv-B", shell, { docKind: "", isActiveDoc: true });
    assert.equal(appDirtyRes.ok, false);
    assert.match(appDirtyRes.userMessage, /小应用信息.*保存/);
  }

  // 2) Standalone FlowTask (.chat-project-workspace) auto-narrows to .project-workspace-split__main
  //    so focusing ProjectChatDock textarea NEVER false-blocks detaching the project,
  //    AND standalone portals carry data-aux-owner-conv="__flowtask__" without leaking to conv-B!
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div class="chat-project-workspace">
        <div class="project-workspace-split">
          <div class="project-workspace-split__main" data-aux-standalone-flowtask-main="true" data-aux-owner-conv="__flowtask__" data-aux-owner-project="proj-1">
            <div class="flow-chart"></div>
          </div>
          <div class="project-chat-dock">
            <textarea id="dock-input">typing chat message</textarea>
          </div>
        </div>
      </div>
      <aside id="conv-B-ft" data-aux-owner-conv="conv-B" data-aux-active-project="proj-1"></aside>
    </body></html>`, { url: "http://localhost/" });
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    const ws = dom.window.document.querySelector(".chat-project-workspace");
    const dockInput = dom.window.document.getElementById("dock-input");
    const convBFt = dom.window.document.getElementById("conv-B-ft");

    dockInput.focus();
    const standaloneRes = extractFlowtaskHandoff(ws, { conversationId: "__flowtask__", projectId: "proj-1" });
    assert.equal(standaloneRes.ok, true, "focusing ProjectChatDock textarea must NOT block standalone FlowTask detach");

    // Portaled calendar owned by standalone "__flowtask__" blocks standalone, does NOT leak to conv-B proj-1!
    const cal = dom.window.document.createElement("div");
    cal.className = "chore-region-calendar-modal";
    cal.setAttribute("role", "dialog");
    cal.setAttribute("aria-modal", "true");
    cal.setAttribute("data-aux-modal-kind", "chore_calendar_modal");
    cal.setAttribute("data-aux-owner-conv", "__flowtask__");
    cal.setAttribute("data-aux-owner-project", "proj-1");
    dom.window.document.body.appendChild(cal);

    assert.equal(extractFlowtaskHandoff(ws, { conversationId: "__flowtask__", projectId: "proj-1" }).ok, false);
    assert.equal(extractFlowtaskHandoff(convBFt, { conversationId: "conv-B", projectId: "proj-1" }).ok, true);
    cal.remove();
  }

  // 3) AddProjectMemberModal with data-aux-owner-project="proj-2" MUST NOT block proj-1, MUST block proj-2
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <aside id="ft" data-aux-owner-conv="conv-B" data-aux-active-project="proj-1">
        <div class="ftc-root" data-aux-owner-project="proj-2">
          <div class="add-member-modal" role="dialog" aria-modal="true" data-aux-modal-kind="add_member_modal" data-aux-owner-project="proj-2">
            <h3>添加成员到「项目二」</h3>
          </div>
        </div>
      </aside>
    </body></html>`, { url: "http://localhost/" });
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    const ft = dom.window.document.getElementById("ft");
    assert.equal(extractFlowtaskHandoff(ft, { conversationId: "conv-B", projectId: "proj-1", isActiveProject: true }).ok, true);
    const p2 = extractFlowtaskHandoff(ft, { conversationId: "conv-B", projectId: "proj-2", isActiveProject: false });
    assert.equal(p2.ok, false);
    assert.equal(p2.blockerKind, "add_member_modal");
  }

  // 4) Canonical inspectAuxSlotPreBlurGuard: idle focused EditableTitle does NOT false-block; FlowBase dirty/inline/imageCrop/orphan portal ALL block!
  {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="aux-slot" class="aux-kind-slot aux-kind-slot--cowriter" data-aux-owner-conv="conv-B" data-aux-owner-doc="doc-B">
        <h1 id="t" class="doc-title-display" contenteditable="true" data-editable-title-managed="true" data-editable-title-editing="true">标题</h1>
      </div>
    </body></html>`, { url: "http://localhost/" });
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    const slot = dom.window.document.getElementById("aux-slot");
    const t = dom.window.document.getElementById("t");
    t.focus();
    const item = { kind: "cowriter", itemId: "doc-B", ownerConversationId: "conv-B", meta: { docKind: "rich" } };
    assert.equal(inspectAuxSlotPreBlurGuard(slot, item).ok, true, "aux fallback guard must NOT over-block idle focused EditableTitle");

    t.setAttribute("data-editable-title-dirty", "true");
    assert.equal(inspectAuxSlotPreBlurGuard(slot, item).ok, false);
    t.removeAttribute("data-editable-title-dirty");

    const dirtyDiv = dom.window.document.createElement("div");
    dirtyDiv.setAttribute("data-aux-flowbase-dirty", "true");
    dirtyDiv.setAttribute("data-aux-flowbase-dirty-label", "仪表盘");
    slot.appendChild(dirtyDiv);
    const fbGuard = inspectAuxSlotPreBlurGuard(slot, { ...item, meta: { docKind: "flowbase" } });
    assert.equal(fbGuard.ok, false);
    assert.match(fbGuard.userMessage, /仪表盘.*保存/);
    dirtyDiv.remove();

    const crop = dom.window.document.createElement("div");
    crop.setAttribute("data-aux-modal-kind", "image_crop");
    slot.appendChild(crop);
    assert.equal(inspectAuxSlotPreBlurGuard(slot, item).ok, false);
    crop.remove();
  }

  // 5) Yjs cross-window undo boundary: truthful notice gating (edited vs unsynced vs untouched vs read-only)
  {
    __resetDocSessionPool();
    // 5a) Edited synced doc -> truthful notice (does NOT falsely claim "未同步改动")
    const srcKey = makeDocSessionKey("doc-undo", "conv-1");
    const session = acquireDocSession(srcKey, "", () => null);
    session.ydoc.getText("content").insert(0, "CRDT text preserved");

    const exported = extractCowriterDocHandoff("doc-undo", "conv-1", null, { docKind: "rich", title: "Undo Test" });
    assert.equal(exported.ok, true);
    assert.equal(exported.handoff.hasYjsSession, true);
    assert.equal(exported.handoff.hasLocalUndoHistory, true);
    assert.equal(exported.handoff.undoHistoryPreserved, false, "must explicitly declare undoHistoryPreserved: false");
    assert.equal(exported.handoff.undoResetNotice, FLOWDOC_CROSS_WINDOW_UNDO_NOTICE);
    assert.doesNotMatch(exported.handoff.undoResetNotice, /未同步改动/);

    // Target window starts with fresh pool, seeds from handoff, and consumes one-shot UI notice
    __resetDocSessionPool();
    const seeded = applyCowriterDocHandoffBeforeMount("doc-undo", "conv-1", exported.handoff);
    assert.equal(seeded, true);
    const dstSession = acquireDocSession(srcKey, "", () => null);
    assert.equal(dstSession.ydoc.getText("content").toString(), "CRDT text preserved");
    assert.equal(consumeDocSessionUndoResetNotice("doc-undo", "conv-1"), FLOWDOC_CROSS_WINDOW_UNDO_NOTICE);
    assert.equal(consumeDocSessionUndoResetNotice("doc-undo", "conv-1"), "", "notice must be consumed once");

    // 5b) Re-exporting from target window with ZERO new edits must NOT re-emit undoResetNotice!
    const reExported = extractCowriterDocHandoff("doc-undo", "conv-1", null, { docKind: "rich", title: "Undo Test" });
    assert.equal(reExported.ok, true);
    assert.equal(reExported.handoff.hasLocalUndoHistory, false);
    assert.equal(reExported.handoff.undoResetNotice || "", "");

    // 5c) Untouched static doc & read-only doc MUST NOT emit undoResetNotice!
    const roKey = makeDocSessionKey("doc-ro", "conv-1");
    acquireDocSession(roKey, "ro-prov", () => ({
      _readOnly: true,
      _queue: [],
      _updateCount: 0,
      synced: true,
      ws: { readyState: 1, bufferedAmount: 0 },
      destroy() {},
    }));
    const roExport = extractCowriterDocHandoff("doc-ro", "conv-1", null, { docKind: "rich" });
    assert.equal(roExport.ok, true);
    assert.equal(roExport.handoff.hasLocalUndoHistory, false);
    assert.equal(roExport.handoff.undoResetNotice || "", "");
    __resetDocSessionPool();
    applyCowriterDocHandoffBeforeMount("doc-ro", "conv-1", roExport.handoff);
    assert.equal(peekDocSessionUndoResetNotice("doc-ro", "conv-1"), "");

    // 5d) Offline unsynced doc (pendingQueueCount > 0) uses UNSYNCED notice accurately
    const offKey = makeDocSessionKey("doc-offline", "conv-1");
    const offSess = acquireDocSession(offKey, "off-prov", () => ({
      _readOnly: false,
      _queue: [new Uint8Array([1, 2, 3]).buffer],
      _updateCount: 1,
      synced: false,
      ws: { readyState: 3, bufferedAmount: 0 },
      destroy() {},
    }));
    offSess.ydoc.getText("content").insert(0, "offline edit");
    const offExport = extractCowriterDocHandoff("doc-offline", "conv-1", null, { docKind: "rich" });
    assert.equal(offExport.handoff.undoResetNotice, FLOWDOC_CROSS_WINDOW_UNDO_UNSYNCED_NOTICE);

    // 5e) Explicit Editor undoManager.clear() (canUndo=false, canRedo=false) suppresses stale notice
    recordDocSessionUndoState("doc-offline", "conv-1", { canUndo: false, canRedo: false });
    const clearedExport = extractCowriterDocHandoff("doc-offline", "conv-1", null, { docKind: "rich" });
    assert.equal(clearedExport.handoff.hasLocalUndoHistory, false);
    assert.equal(clearedExport.handoff.undoResetNotice || "", "");
    __resetDocSessionPool();
  }
});

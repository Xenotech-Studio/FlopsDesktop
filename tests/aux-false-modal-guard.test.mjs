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
  checkCowriterCloseSafety,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  formatFlowtaskBlockerMessage,
  inspectCowriterBlockingState,
  inspectFlowtaskEditingState,
} from "../src/lib/auxWorkspaceHandoff.js";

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
  doc.body.appendChild(wp);
  assert.match(extractCowriterDocHandoff("doc-a", "conv-1", shell).userMessage, /配置网页/);
  wp.remove();

  const feishu = doc.createElement("div");
  feishu.className = "feishu-sync-modal";
  feishu.setAttribute("role", "dialog");
  feishu.setAttribute("aria-modal", "true");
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

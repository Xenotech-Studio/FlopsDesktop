import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import * as Y from "yjs";
import { createEditor, Transforms } from "slate";
import { withReact, Slate, Editable } from "slate-react";
import { withYjs, withYHistory, YjsEditor } from "@slate-yjs/core";

import CowriterFlowDocTreeSidebar from "../../src/components/CowriterFlowDocTreeSidebar.jsx";
import CoplannerProjectTreeSidebar from "../../src/components/CoplannerProjectTreeSidebar.jsx";
import CowriterDocPane from "../../src/components/CowriterDocPane.jsx";
import { AuxCocoderItemHost, AuxFlowDocItemHost } from "../../src/components/AuxMultiKindHosts.jsx";
import EditableTitle from "../../src/components/EditableTitle.jsx";
import FeishuSyncModal from "../../src/components/FeishuSyncModal.jsx";
import FlowDocToast from "../../src/components/FlowDocToast.jsx";
import TreeDeleteDialog from "../../src/components/TreeDeleteDialog.jsx";
import VisualEditPanel from "../../src/flowdoc-editor-core/Editor/components/VisualEditPanel.jsx";
import EquationPopover from "../../src/flowdoc-editor-core/Editor/components/EquationPopover.jsx";
import ImageCropOverlay from "../../src/flowdoc-editor-core/Editor/components/ImageCropOverlay.jsx";
import DashboardView from "../../src/flowdoc-editor-core/flowbase/DashboardView.jsx";
import AppView from "../../src/flowdoc-editor-core/flowbase/AppView.jsx";
import { setFlowBaseAuthProvider, setFlowBaseApiBaseUrl } from "../../src/flowdoc-editor-core/flowbase/flowBaseAuth.js";
import EditProjectModal from "../../src/flowtask-core/components/EditProjectModal/EditProjectModal.jsx";
import AddProjectMemberModal from "../../src/flowtask-core/components/AddProjectMemberModal/AddProjectMemberModal.jsx";
import ProjectSelectModal from "../../src/flowtask-core/components/ProjectSelectModal/ProjectSelectModal.jsx";
import ChoreRegionCalendarModal from "../../src/flowtask-core/components/FlowChart/ChoreRegionCalendarModal.jsx";
import { TaskInspectorBottomPanel } from "../../src/flowtask-core/sidebar/TaskInspectorSidebar.jsx";
import { configureFlowTaskCore } from "../../src/flowtask-core/core/deps.jsx";
import {
  __resetDocSessionPool,
  acquireDocSession,
  makeDocSessionKey,
  peekDocSessionUndoResetNotice,
} from "../../src/flowdoc/cowriterDocSession.js";
import {
  applyCowriterDocHandoffBeforeMount,
  checkCowriterCloseSafety,
  consumeDocSessionUndoResetNotice,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  formatFlowdocBlockerMessage,
  inspectAuxSlotPreBlurGuard,
  inspectCowriterBlockingState,
  inspectCowriterPreBlurBlocker,
  inspectFlowtaskEditingState,
} from "../../src/lib/auxWorkspaceHandoff.js";
import {
  createCobrowserPointerTabDragController,
  serializeClientRect,
} from "../../src/lib/cobrowserPointerTabDrag.mjs";

setFlowBaseAuthProvider(() => ({ Authorization: "Bearer e2e-token" }));
setFlowBaseApiBaseUrl("");
configureFlowTaskCore({
  fetchUserCandidates: async () => [{ userId: "u-new", name: "新成员" }],
  fetchProjectUsers: async () => [],
  requestUserInfo: (_uid, cb) => cb?.({ user_id: "u1", name: "测试用户" }),
});

const E2E_FB_TABLES = [
  {
    id: "tbl-1",
    name: "主表",
    schema: [
      { id: "f_title", name: "名称", type: "text" },
      { id: "f_num", name: "数量", type: "number" },
    ],
  },
];

function noop() {}

function HarnessApp() {
  const [activeConv, setActiveConv] = useState("conv-B");
  const [docSidebarOpen, setDocSidebarOpen] = useState(false);
  const [taskSidebarOpen, setTaskSidebarOpen] = useState(false);

  // FlowDoc real modals/overlays state
  const [convAVisualOpen, setConvAVisualOpen] = useState(false);
  const [convATreeDeleteOpen, setConvATreeDeleteOpen] = useState(false);
  const [convAFeishuOpen, setConvAFeishuOpen] = useState(false);
  const [convBEquationOpen, setConvBEquationOpen] = useState(false);
  const [convBCropOpen, setConvBCropOpen] = useState(false);
  const [convBRichToolbarOpen, setConvBRichToolbarOpen] = useState(false);
  const [convBFlowbaseOpen, setConvBFlowbaseOpen] = useState(false);
  const [convBFlowbaseSubMode, setConvBFlowbaseSubMode] = useState(""); // "" | "dashboard" | "appview"
  const [convBTreeDeleteDocId, setConvBTreeDeleteDocId] = useState("");
  const [convBTitle, setConvBTitle] = useState("初始文档标题");
  const [titleSaveDelayMs, setTitleSaveDelayMs] = useState(0);
  const [committedEquationTex, setCommittedEquationTex] = useState("x^2");
  const [toastState, setToastState] = useState({ isOpen: false, message: "", type: "info", duration: 4500 });

  // FlowTask real modals/overlays state
  const [convAChoreCalOpen, setConvAChoreCalOpen] = useState(false);
  const [convBEditProj2Open, setConvBEditProj2Open] = useState(false);
  const [convBAddMemberProj2Open, setConvBAddMemberProj2Open] = useState(false);
  const [convBProjSelectOpen, setConvBProjSelectOpen] = useState(false);
  const [convBInspectorOpen, setConvBInspectorOpen] = useState(false);
  const [auxTaskHidden, setAuxTaskHidden] = useState(false);
  const [standaloneFtOpen, setStandaloneFtOpen] = useState(false);
  const [standaloneCalOpen, setStandaloneCalOpen] = useState(false);
  const [auxCocoderHostOpen, setAuxCocoderHostOpen] = useState(false);
  const [auxFlowdocHostOpen, setAuxFlowdocHostOpen] = useState(false);
  const [reclaimPaneMode, setReclaimPaneMode] = useState("unmounted"); // "unmounted" | "fresh_doc"
  const auxCocoderHandlersRef = useRef(null);
  const auxFlowdocHandlersRef = useRef(null);
  const registerCocoderHandlers = useMemo(
    () => (_key, h) => {
      auxCocoderHandlersRef.current = h;
      return () => {
        if (auxCocoderHandlersRef.current === h) auxCocoderHandlersRef.current = null;
      };
    },
    [],
  );
  const registerFlowdocHandlers = useMemo(
    () => (_key, h) => {
      auxFlowdocHandlersRef.current = h;
      return () => {
        if (auxFlowdocHandlersRef.current === h) auxFlowdocHandlersRef.current = null;
      };
    },
    [],
  );
  const [convBTask, setConvBTask] = useState({
    id: "task-1",
    title: "现有任务标题",
    note: "现有备注内容",
    done: true,
    completed_time: "2027-01-02T08:00:00Z",
    creator: "user-1",
    project_id: "proj-1",
    childrenId: [],
  });

  // Notice & drag log
  const [blockedNotices, setBlockedNotices] = useState([]);
  const noticesRef = useRef([]);
  const pushNotice = (msg) => {
    noticesRef.current = [...noticesRef.current, msg];
    setBlockedNotices(noticesRef.current);
  };

  // Refs for real DOM scopes
  const convACowriterRef = useRef(null);
  const convBCowriterRef = useRef(null);
  const convACoplannerRef = useRef(null);
  const convBCoplannerRef = useRef(null);
  const convBDetailSlotRef = useRef(null);
  const docTabBarRef = useRef(null);
  const taskTabBarRef = useRef(null);

  // Real Slate editors for VisualEditPanel & EquationPopover (real Yjs/Slate paths!)
  const slateEditorA = useMemo(() => {
    const ed = withReact(createEditor());
    ed.children = [
      { type: "visual", mode: "svg", code: "<svg></svg>", title: "图表", children: [{ text: "" }] },
    ];
    return ed;
  }, []);
  const [slateAValue, setSlateAValue] = useState(slateEditorA.children);

  const slateEditorB = useMemo(() => {
    const ed = withReact(createEditor());
    ed.isInline = (el) => el.type === "equation";
    ed.isVoid = (el) => el.type === "equation";
    ed.children = [
      {
        type: "paragraph",
        children: [
          { text: "公式：" },
          { type: "equation", tex: "x^2", children: [{ text: "" }] },
          { text: "" },
        ],
      },
    ];
    return ed;
  }, []);
  const [slateBValue, setSlateBValue] = useState(slateEditorB.children);

  // Real IME listeners mirroring CowriterDocPane
  useEffect(() => {
    const panes = [convACowriterRef.current, convBCowriterRef.current].filter(Boolean);
    const onCompStart = (ev) => {
      const layer = ev.target?.closest?.(".cowriter-doc-session-layer") || ev.currentTarget;
      layer?.setAttribute?.("data-aux-ime-composing", "true");
    };
    const clearIme = (ev) => {
      const root = ev.currentTarget;
      root?.removeAttribute?.("data-aux-ime-composing");
      root?.querySelectorAll?.('[data-aux-ime-composing="true"]').forEach((n) => n.removeAttribute("data-aux-ime-composing"));
    };
    for (const p of panes) {
      p.addEventListener("compositionstart", onCompStart, true);
      p.addEventListener("compositionend", clearIme, true);
      p.addEventListener("blur", clearIme, true);
    }
    return () => {
      for (const p of panes) {
        p.removeEventListener("compositionstart", onCompStart, true);
        p.removeEventListener("compositionend", clearIme, true);
        p.removeEventListener("blur", clearIme, true);
      }
    };
  }, []);

  // Real pointer drag controller wired to Electron main process IPC (window.auxTestApi)
  const ptrDragRef = useRef(null);
  if (!ptrDragRef.current) {
    ptrDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => window.auxTestApi,
      onBlocked: (msg) => pushNotice(msg),
    });
  }

  const startFlowdocTabDrag = (e, { convId, docId, title, docKind = "rich", isActiveDoc = true }) => {
    const paneEl = convId === "conv-A" ? convACowriterRef.current : convBCowriterRef.current;
    // Mirrors CowriterDocPane.jsx pre-blur pointerdown snapshot!
    const preBlurBlocker = inspectCowriterPreBlurBlocker(paneEl, {
      docId,
      conversationId: convId,
      docKind,
      isActiveDoc,
    });
    ptrDragRef.current.begin(e, {
      getSourceTabStripRect: () => serializeClientRect(docTabBarRef.current),
      getSourceContainerRect: () => serializeClientRect(paneEl),
      getPreviewSize: () => ({ width: 520, height: 420 }),
      buildStartPayload: () => {
        if (preBlurBlocker?.blocked) {
          return {
            kind: "cowriter",
            itemId: docId,
            ownerConversationId: convId,
            title,
            url: "",
            meta: { docKind },
            handoffState: null,
            canLosslessTransfer: false,
            blockedCode: "cowriter_active_modal_blocked",
            blockedReason: formatFlowdocBlockerMessage(preBlurBlocker, "move"),
          };
        }
        const ext = extractCowriterDocHandoff(docId, convId, paneEl, { docKind, title, isActiveDoc });
        return {
          kind: "cowriter",
          itemId: docId,
          ownerConversationId: convId,
          title,
          url: "",
          meta: { docKind },
          handoffState: ext.ok ? ext.handoff : null,
          canLosslessTransfer: ext.ok,
          blockedCode: ext.ok ? "" : ext.reason,
          blockedReason: ext.ok ? "" : ext.userMessage,
        };
      },
    });
  };

  const startFlowtaskTabDrag = (e, { convId, projectId, title, isActiveProject = true }) => {
    const paneEl = convId === "conv-A" ? convACoplannerRef.current : convBCoplannerRef.current;
    const extraContainers = convId === "conv-B" && convBDetailSlotRef.current ? [convBDetailSlotRef.current] : [];
    // Mirrors CoplannerPane.jsx synchronous pointerdown snapshot BEFORE Chromium blurs detail-slot textarea!
    const extractedAtDown = extractFlowtaskHandoff(paneEl, {
      conversationId: convId,
      projectId,
      title,
      extraContainers,
      isActiveProject,
    });
    ptrDragRef.current.begin(e, {
      getSourceTabStripRect: () => serializeClientRect(taskTabBarRef.current),
      getSourceContainerRect: () => serializeClientRect(paneEl),
      getPreviewSize: () => ({ width: 520, height: 420 }),
      buildStartPayload: () => {
        const ext = !extractedAtDown.ok
          ? extractedAtDown
          : extractFlowtaskHandoff(paneEl, {
              conversationId: convId,
              projectId,
              title,
              extraContainers,
              isActiveProject,
            });
        return {
          kind: "coplanner",
          itemId: projectId,
          ownerConversationId: convId,
          title,
          url: "",
          meta: { projectId, editing: !ext.ok },
          handoffState: ext.ok ? ext.handoff : null,
          canLosslessTransfer: ext.ok,
          blockedCode: ext.ok ? "" : ext.reason,
          blockedReason: ext.ok ? "" : ext.userMessage,
        };
      },
    });
  };

  // Expose deterministic test driver hook on window for Electron test runner
  useEffect(() => {
    window.__E2E_HARNESS__ = {
      setActiveConv,
      setDocSidebarOpen,
      setTaskSidebarOpen,
      setConvAVisualOpen,
      setConvATreeDeleteOpen,
      setConvAFeishuOpen,
      setConvBEquationOpen,
      setConvBCropOpen,
      setConvBRichToolbarOpen,
      setConvBFlowbaseOpen,
      setConvBFlowbaseSubMode,
      setConvBTreeDeleteDocId,
      setTitleSaveDelayMs,
      setConvAChoreCalOpen,
      setConvBEditProj2Open,
      setConvBAddMemberProj2Open,
      setConvBProjSelectOpen,
      setConvBInspectorOpen,
      setAuxTaskHidden,
      setStandaloneFtOpen,
      setStandaloneCalOpen,
      setAuxCocoderHostOpen,
      setAuxFlowdocHostOpen,
      setReclaimPaneMode,
      invokeRealCocoderExportSync: () => {
        const h = auxCocoderHandlersRef.current;
        if (!h) return { registered: false };
        if (typeof h.exportHandoffSync !== "function") return { registered: true, hasSync: false };
        try {
          const res = h.exportHandoffSync();
          return { registered: true, hasSync: true, threw: false, res };
        } catch (err) {
          return { registered: true, hasSync: true, threw: true, errorName: err?.name || "", errorMessage: err?.message || String(err) };
        }
      },
      inspectRealAuxFlowdocHandlers: () => {
        const h = auxFlowdocHandlersRef.current;
        if (!h) return { registered: false };
        return {
          registered: true,
          hasSync: typeof h.exportHandoffSync === "function",
          hasAsync: typeof h.exportHandoff === "function",
        };
      },
      checkReadonlyAndStaticYjsNotice: () => {
        __resetDocSessionPool();
        const kRo = makeDocSessionKey("doc-ro-e2e", "conv-B");
        acquireDocSession(kRo, "ro-key", () => ({
          _readOnly: true,
          _queue: [],
          _updateCount: 0,
          synced: true,
          ws: { readyState: 1, bufferedAmount: 0 },
          destroy: noop,
        }));
        const roExp = extractCowriterDocHandoff("doc-ro-e2e", "conv-B", null, { docKind: "rich" });
        const kStatic = makeDocSessionKey("doc-static-e2e", "conv-B");
        acquireDocSession(kStatic, "", () => null);
        const staticExp = extractCowriterDocHandoff("doc-static-e2e", "conv-B", null, { docKind: "rich" });
        __resetDocSessionPool();
        return {
          roNotice: roExp.handoff?.undoResetNotice || "",
          roHasUndo: Boolean(roExp.handoff?.hasLocalUndoHistory),
          staticNotice: staticExp.handoff?.undoResetNotice || "",
          staticHasUndo: Boolean(staticExp.handoff?.hasLocalUndoHistory),
        };
      },
      seedEditedDocForFreshPaneReclaim: () => {
        __resetDocSessionPool();
        const k = makeDocSessionKey("doc-reclaim-e2e", "conv-R");
        const s = acquireDocSession(k, "", () => null);
        const sh = s.ydoc.get("content", Y.XmlText);
        const ed = withYHistory(withYjs(withReact(createEditor()), sh));
        YjsEditor.connect(ed);
        Transforms.insertNodes(ed, { type: "paragraph", children: [{ text: "Fresh mount reclaim content" }] });
        YjsEditor.flushLocalChanges(ed);
        const exp = extractCowriterDocHandoff("doc-reclaim-e2e", "conv-R", null, { docKind: "rich" });
        YjsEditor.disconnect(ed);
        __resetDocSessionPool();
        const seeded = applyCowriterDocHandoffBeforeMount("doc-reclaim-e2e", "conv-R", exp.handoff);
        return { seeded, peekBefore: peekDocSessionUndoResetNotice("doc-reclaim-e2e", "conv-R") };
      },
      peekUndoNotice: (docId, convId) => peekDocSessionUndoResetNotice(docId, convId),
      inspectStandaloneFlowtask: (projectId = "proj-1") => {
        const ws = document.querySelector(".chat-project-workspace");
        return extractFlowtaskHandoff(ws, { conversationId: "__flowtask__", projectId });
      },
      inspectAuxFallbackDoc: (docKind = "rich") => {
        return inspectAuxSlotPreBlurGuard(convBCowriterRef.current, {
          kind: "cowriter",
          itemId: "doc-B",
          ownerConversationId: "conv-B",
          meta: { docKind },
        });
      },
      runRealYjsUndoBoundaryCheck: () => {
        __resetDocSessionPool();
        const key = makeDocSessionKey("doc-yjs-e2e", "conv-B");
        const srcEntry = acquireDocSession(key, "", () => null);
        const sharedA = srcEntry.ydoc.get("content", Y.XmlText);
        const edA = withYHistory(withYjs(withReact(createEditor()), sharedA));
        YjsEditor.connect(edA);
        Transforms.insertNodes(edA, { type: "paragraph", children: [{ text: "Hello Yjs Cross-Window" }] }, { at: [0] });
        YjsEditor.flushLocalChanges(edA);
        edA.undoManager?.stopCapturing?.();
        const undoBefore = edA.undoManager?.undoStack?.length || 0;
        const textA = edA.children.map((n) => (n.children || []).map((c) => c.text || "").join("")).join("\n");
        const ext = extractCowriterDocHandoff("doc-yjs-e2e", "conv-B", null, { docKind: "rich", title: "Yjs Doc" });
        YjsEditor.disconnect(edA);

        __resetDocSessionPool();
        const seeded = applyCowriterDocHandoffBeforeMount("doc-yjs-e2e", "conv-B", ext.handoff);
        const dstEntry = acquireDocSession(key, "", () => null);
        const sharedB = dstEntry.ydoc.get("content", Y.XmlText);
        const edB = withYHistory(withYjs(withReact(createEditor()), sharedB));
        YjsEditor.connect(edB);
        const textB = edB.children.map((n) => (n.children || []).map((c) => c.text || "").join("")).join("\n");
        const undoAfter = edB.undoManager?.undoStack?.length || 0;
        YjsEditor.disconnect(edB);
        const uiNotice = consumeDocSessionUndoResetNotice("doc-yjs-e2e", "conv-B");
        const uiNoticeSecond = consumeDocSessionUndoResetNotice("doc-yjs-e2e", "conv-B");
        if (uiNotice) {
          setToastState({ isOpen: true, message: uiNotice, type: "info", duration: 4500 });
        }
        __resetDocSessionPool();
        return {
          exportedOk: ext.ok,
          hasYjsSession: Boolean(ext.handoff?.hasYjsSession),
          undoHistoryPreserved: ext.handoff?.undoHistoryPreserved,
          seeded,
          textA,
          textB,
          textPreserved: textA === textB && textB.includes("Hello Yjs Cross-Window"),
          undoBefore,
          undoAfter,
          uiNotice,
          uiNoticeSecond,
        };
      },
      mountOrphanVisualPortal: () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const r = createRoot(host);
        const orphanEd = withReact(createEditor());
        orphanEd.children = [{ type: "visual", mode: "svg", code: "<svg></svg>", title: "孤儿图", children: [{ text: "" }] }];
        r.render(<VisualEditPanel editor={orphanEd} path={[0]} onClose={noop} />);
        return () => {
          r.unmount();
          host.remove();
        };
      },
      inspectDocPreBlur: (convId, docId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACowriterRef.current : convBCowriterRef.current;
        const r = inspectCowriterPreBlurBlocker(paneEl, { conversationId: convId, docId, ...opts });
        return { blocked: r.blocked, kind: r.kind, label: r.label };
      },
      clearNotices: () => {
        noticesRef.current = [];
        setBlockedNotices([]);
      },
      getNotices: () => [...noticesRef.current],
      getCommittedEquationTex: () => {
        try {
          return slateEditorB.children?.[0]?.children?.[1]?.tex || "";
        } catch {
          return "";
        }
      },
      inspectDoc: (convId, docId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACowriterRef.current : convBCowriterRef.current;
        return extractCowriterDocHandoff(docId, convId, paneEl, opts);
      },
      checkDocClose: (convId, docId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACowriterRef.current : convBCowriterRef.current;
        return checkCowriterCloseSafety(docId, convId, paneEl, opts);
      },
      inspectTask: (convId, projectId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACoplannerRef.current : convBCoplannerRef.current;
        const extraContainers = convId === "conv-B" && convBDetailSlotRef.current ? [convBDetailSlotRef.current] : [];
        return extractFlowtaskHandoff(paneEl, {
          conversationId: convId,
          projectId,
          extraContainers,
          ...opts,
        });
      },
      inspectFlowdocRaw: (convId, docId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACowriterRef.current : convBCowriterRef.current;
        return inspectCowriterBlockingState(paneEl, { conversationId: convId, docId, ...opts });
      },
      inspectFlowtaskRaw: (convId, projectId, opts = {}) => {
        const paneEl = convId === "conv-A" ? convACoplannerRef.current : convBCoplannerRef.current;
        const extraContainers = convId === "conv-B" && convBDetailSlotRef.current ? [convBDetailSlotRef.current] : [];
        return inspectFlowtaskEditingState(paneEl, { conversationId: convId, projectId, extraContainers, ...opts });
      },
    };
  }, [slateEditorB]);

  const fakeFeishuApi = useMemo(
    () => ({
      listLinks: async () => [],
      listAccounts: async () => [],
    }),
    [],
  );

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: 8 }}>
      <style>{`
        .chat-panel-layer { position: relative; }
        .chat-panel-layer.is-hidden-conv { visibility: hidden; position: absolute; inset: 0; pointer-events: none; }
        .cowriter-doc-floating-bar { display: flex; gap: 8px; padding: 6px; background: #eee; }
        .tab-btn { padding: 6px 12px; cursor: grab; border: 1px solid #999; background: #fff; }
      `}</style>

      {/* Conversation A (can be hidden/inert while conv-B is active!) */}
      <div
        id="conv-A-layer"
        className={`chat-panel-layer${activeConv !== "conv-A" ? " is-hidden-conv" : ""}`}
        aria-hidden={activeConv !== "conv-A" ? "true" : undefined}
        inert={activeConv !== "conv-A" ? "" : undefined}
        data-aux-owner-conv="conv-A"
      >
        <div ref={convACowriterRef} data-aux-owner-conv="conv-A" data-aux-active-doc="doc-A">
          <div className="cowriter-doc-floating-bar">
            <button
              id="tab-doc-A"
              type="button"
              role="tab"
              className="tab-btn"
              onPointerDown={(e) =>
                startFlowdocTabDrag(e, { convId: "conv-A", docId: "doc-A", title: "Doc A", isActiveDoc: true })
              }
            >
              Doc A
            </button>
          </div>
          <div className="cowriter-doc-session-layer" data-aux-owner-conv="conv-A" data-aux-owner-doc="doc-A">
            <Slate editor={slateEditorA} initialValue={slateAValue} onChange={setSlateAValue}>
              <Editable />
            </Slate>
            {convAVisualOpen ? (
              <VisualEditPanel
                editor={slateEditorA}
                path={[0]}
                onClose={() => setConvAVisualOpen(false)}
              />
            ) : null}
            {convATreeDeleteOpen ? (
              <TreeDeleteDialog
                request={{ single: true, ids: ["doc-A"] }}
                flat={[{ id: "doc-A", name: "Doc A", parentId: null }]}
                treeManager={{ deleteItem: async () => {} }}
                ownerConversationId="conv-A"
                onClose={() => setConvATreeDeleteOpen(false)}
                onChanged={noop}
              />
            ) : null}
            {convAFeishuOpen
              ? createPortal(
                  <FeishuSyncModal
                    isOpen
                    docId="doc-A"
                    ownerConversationId="conv-A"
                    api={fakeFeishuApi}
                    onClose={() => setConvAFeishuOpen(false)}
                  />,
                  document.body,
                )
              : null}
          </div>
        </div>

        <aside ref={convACoplannerRef} data-aux-owner-conv="conv-A" data-aux-active-project="proj-A">
          {convAChoreCalOpen ? (
            <ChoreRegionCalendarModal
              open
              parentId="pg-1"
              regionTitle="周期日历 A"
              tasks={[{ id: "pg-1", title: "周期日历 A", type: "periodic_group", project_id: "proj-A", childrenId: [] }]}
              ownerConversationId="conv-A"
              ownerProjectId="proj-A"
              onClose={() => setConvAChoreCalOpen(false)}
            />
          ) : null}
        </aside>
      </div>

      {/* Conversation B (active workspace with real FlowDoc + real FlowTask + real tree sidebars!) */}
      <div
        id="conv-B-layer"
        className={`chat-panel-layer${activeConv !== "conv-B" ? " is-hidden-conv" : ""}`}
        aria-hidden={activeConv !== "conv-B" ? "true" : undefined}
        inert={activeConv !== "conv-B" ? "" : undefined}
        data-aux-owner-conv="conv-B"
      >
        <div ref={convBCowriterRef} data-aux-owner-conv="conv-B" data-aux-active-doc="doc-B">
          <CowriterFlowDocTreeSidebar
            open={docSidebarOpen}
            onClose={() => setDocSidebarOpen(false)}
            treeManager={null}
            activeDocId="doc-B"
            openDocIds={["doc-B"]}
            onOpenDocument={noop}
            currentConversationId="conv-B"
          />
          <div className="cowriter-doc-floating-bar" ref={docTabBarRef}>
            <button
              id="tab-doc-B"
              type="button"
              role="tab"
              className="tab-btn"
              onPointerDown={(e) =>
                startFlowdocTabDrag(e, { convId: "conv-B", docId: "doc-B", title: convBTitle, isActiveDoc: true })
              }
            >
              Doc B
            </button>
          </div>
          <div className="cowriter-doc-session-layer" data-aux-owner-conv="conv-B" data-aux-owner-doc="doc-B">
            <EditableTitle
              title={convBTitle}
              onSave={async (next) => {
                if (titleSaveDelayMs > 0) await new Promise((r) => setTimeout(r, titleSaveDelayMs));
                setConvBTitle(next);
              }}
            />
            <div className="cowriter-rich-editor-wrap">
              <Slate editor={slateEditorB} initialValue={slateBValue} onChange={setSlateBValue}>
                <Editable
                  renderElement={({ attributes, children, element }) => {
                    if (element.type === "equation") {
                      return (
                        <span {...attributes} contentEditable={false} data-eq="1">
                          [{element.tex}]
                          {children}
                        </span>
                      );
                    }
                    return <p {...attributes}>{children}</p>;
                  }}
                />
              </Slate>
            </div>
            {convBEquationOpen ? (
              <EquationPopover
                editor={slateEditorB}
                path={[0, 1]}
                initialTex={committedEquationTex}
                onClose={() => {
                  setConvBEquationOpen(false);
                  try {
                    setCommittedEquationTex(slateEditorB.children?.[0]?.children?.[1]?.tex || "");
                  } catch {}
                }}
              />
            ) : null}
            {convBCropOpen ? (
              <ImageCropOverlay
                value={{ x: 0.1, y: 0.1, width: 0.5, height: 0.5 }}
                onChange={noop}
                onConfirm={() => setConvBCropOpen(false)}
                onCancel={() => setConvBCropOpen(false)}
              />
            ) : null}
            {convBRichToolbarOpen ? (
              <div className="toolbar" style={{ position: "fixed", top: 60, left: 60 }}>
                <select className="toolbar-select" defaultValue="p">
                  <option value="p">正文</option>
                  <option value="h1">标题 1</option>
                </select>
              </div>
            ) : null}
            {convBFlowbaseOpen ? (
              <div className="flowbase-view">
                <select id="fb-filter-select" defaultValue="status">
                  <option value="status">按状态</option>
                </select>
                <table>
                  <tbody>
                    <tr>
                      <td>
                        <input id="fb-cb" type="checkbox" defaultChecked={false} />
                      </td>
                      <td id="fb-cell-td">
                        <span id="fb-cell-edit" contentEditable suppressContentEditableWarning data-aux-flowbase-inline-edit="true">
                          单元格草稿
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            ) : null}
            {convBFlowbaseSubMode === "dashboard" ? (
              <div className="flowbase-view" style={{ height: 340 }}>
                <DashboardView baseId="base-1" dashboardId="dash-1" tables={E2E_FB_TABLES} />
              </div>
            ) : null}
            {convBFlowbaseSubMode === "appview" ? (
              <div className="flowbase-view" style={{ height: 340 }}>
                <AppView baseId="base-1" appId="app-1" tables={E2E_FB_TABLES} />
              </div>
            ) : null}
            {convBTreeDeleteDocId ? (
              <TreeDeleteDialog
                key={convBTreeDeleteDocId}
                request={{ single: true, ids: [convBTreeDeleteDocId] }}
                flat={[{ id: convBTreeDeleteDocId, name: convBTreeDeleteDocId, parentId: null }]}
                treeManager={{ deleteItem: async () => {} }}
                ownerConversationId="conv-B"
                onClose={() => setConvBTreeDeleteDocId("")}
                onChanged={noop}
              />
            ) : null}
          </div>
        </div>

        <div style={{ marginTop: 16, display: auxTaskHidden ? "none" : "block" }}>
          <aside ref={convBCoplannerRef} data-aux-owner-conv="conv-B" data-aux-active-project="proj-1">
            <CoplannerProjectTreeSidebar
              open={taskSidebarOpen}
              onClose={() => setTaskSidebarOpen(false)}
              panelId="coplanner-project-tree-panel"
              selectedProjectId="proj-1"
              openProjectIds={["proj-1", "proj-2"]}
              onSelectProject={noop}
            />
            <div className="cowriter-doc-floating-bar" ref={taskTabBarRef}>
              <button
                id="tab-proj-1"
                type="button"
                role="tab"
                className="tab-btn"
                onPointerDown={(e) =>
                  startFlowtaskTabDrag(e, { convId: "conv-B", projectId: "proj-1", title: "Proj 1", isActiveProject: true })
                }
              >
                Proj 1
              </button>
              <button
                id="tab-proj-2"
                type="button"
                role="tab"
                className="tab-btn"
                onPointerDown={(e) =>
                  startFlowtaskTabDrag(e, { convId: "conv-B", projectId: "proj-2", title: "Proj 2", isActiveProject: false })
                }
              >
                Proj 2 (Inactive)
              </button>
            </div>
            {convBEditProj2Open ? (
              <div className="ftc-root" data-aux-owner-conv="conv-B" data-aux-owner-project="proj-2">
                <EditProjectModal
                  visible
                  project={{ id: "proj-2", name: "Proj 2", members: [] }}
                  onClose={() => setConvBEditProj2Open(false)}
                  onSuccess={() => setConvBEditProj2Open(false)}
                />
              </div>
            ) : null}
            {convBAddMemberProj2Open ? (
              <div className="ftc-root" data-aux-owner-project="proj-2">
                <AddProjectMemberModal
                  visible
                  existingMembers={[]}
                  projectName="项目二"
                  projectId="proj-2"
                  requestUserInfo={(_uid, cb) => cb?.({ user_id: _uid, name: "新成员" })}
                  onClose={() => setConvBAddMemberProj2Open(false)}
                  onConfirm={() => setConvBAddMemberProj2Open(false)}
                />
              </div>
            ) : null}
            {convBProjSelectOpen ? (
              <ProjectSelectModal
                visible
                onClose={() => setConvBProjSelectOpen(false)}
                onConfirm={() => setConvBProjSelectOpen(false)}
                projects={[{ id: "proj-1", name: "Proj 1" }, { id: "proj-2", name: "Proj 2" }]}
                currentProjectId="proj-1"
                taskTitle="测试任务"
              />
            ) : null}
          </aside>
          <div
            ref={convBDetailSlotRef}
            className="coplanner-detail-slot"
            data-aux-owner-conv="conv-B"
            data-aux-owner-project="proj-1"
          >
            {convBInspectorOpen ? (
              <div className="ftc-root">
                <TaskInspectorBottomPanel
                  task={convBTask}
                  tasks={[convBTask]}
                  projectId="proj-1"
                  userId="user-1"
                  onTaskChange={(next) => setConvBTask(next)}
                  onClose={() => setConvBInspectorOpen(false)}
                  userOptions={["user-1"]}
                  requestUserInfo={async () => ({ nickname: "Tester" })}
                  projects={[{ id: "proj-1", name: "Proj 1" }]}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {standaloneFtOpen ? (
        <div className="chat-project-workspace">
          <div className="project-workspace-split">
            <div
              className="project-workspace-split__main"
              data-aux-standalone-flowtask-main="true"
              data-aux-owner-conv="__flowtask__"
              data-aux-owner-project="proj-1"
            >
              {standaloneCalOpen ? (
                <ChoreRegionCalendarModal
                  open
                  parentId="pg-standalone"
                  regionTitle="独立项目日历"
                  tasks={[{ id: "pg-standalone", title: "独立项目日历", type: "periodic_group", project_id: "proj-1", childrenId: [] }]}
                  ownerConversationId="__flowtask__"
                  ownerProjectId="proj-1"
                  onClose={() => setStandaloneCalOpen(false)}
                />
              ) : null}
            </div>
            <div className="project-chat-dock">
              <textarea id="standalone-chat-dock-input" defaultValue="伴随对话输入中" />
            </div>
          </div>
        </div>
      ) : null}

      {auxCocoderHostOpen ? (
        <AuxCocoderItemHost
          item={{
            itemKey: "cocoder:conv-B:dev-1:/repo/demo.js",
            kind: "cocoder",
            itemId: "dev-1:/repo/demo.js",
            ownerConversationId: "conv-B",
            title: "demo.js",
            meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/demo.js", name: "demo.js", safeMode: false, dirty: false },
          }}
          active={true}
          session={{ server_base_url: window.location.origin, access_token: "e2e-token", user_id: "u1" }}
          aux={{
            consumeItemHandoff: async () => ({ ok: false }),
            reportItemLiveState: async () => ({ ok: true }),
          }}
          registerHandlers={registerCocoderHandlers}
          onNotify={noop}
        />
      ) : null}

      {auxFlowdocHostOpen ? (
        <AuxFlowDocItemHost
          item={{
            itemKey: "cowriter:conv-B::doc-aux-e2e",
            kind: "cowriter",
            itemId: "doc-aux-e2e",
            ownerConversationId: "conv-B",
            title: "Aux Doc",
            meta: { docKind: "rich" },
          }}
          active={true}
          session={{ server_base_url: window.location.origin, access_token: "e2e-token", user_id: "u1" }}
          aux={{
            consumeItemHandoff: async () => ({ ok: false }),
            reportItemLiveState: async () => ({ ok: true }),
          }}
          registerHandlers={registerFlowdocHandlers}
          onNotify={noop}
        />
      ) : null}

      {reclaimPaneMode === "fresh_doc" ? (
        <CowriterDocPane
          openDocIds={["doc-reclaim-e2e"]}
          activeDocId="doc-reclaim-e2e"
          conversationId="conv-R"
          serverBaseUrl={window.location.origin}
          getAuthHeaders={() => ({ Authorization: "Bearer e2e-token" })}
          token="e2e-token"
          collabUser={{ id: "u1", name: "E2E" }}
          onSelectDoc={noop}
          onCloseDoc={noop}
          paneActive={true}
        />
      ) : null}

      <FlowDocToast
        isOpen={toastState.isOpen}
        message={toastState.message}
        type={toastState.type}
        duration={toastState.duration}
        onClose={() => setToastState((t) => ({ ...t, isOpen: false }))}
      />

      <div id="notice-log" data-count={blockedNotices.length}>
        {blockedNotices[blockedNotices.length - 1] || ""}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<HarnessApp />);
